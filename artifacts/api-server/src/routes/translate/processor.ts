import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, unlink, writeFile, readFile } from "fs/promises";
import { tmpdir, homedir } from "os";
import { join } from "path";
import { existsSync } from "fs";
import { readdirSync } from "fs";
import { createReadStream } from "fs";
import { logger } from "../../lib/logger.js";
import { updateJob, type StoredSentence } from "./jobs.js";
import { synthesizeEdgeTTS, EDGE_TTS_VOICES } from "./edge-tts.js";
import { hasCookies, getCookiesPath } from "./cookies.js";
import OpenAI from "openai";

const execFileAsync = promisify(execFile);

const workspaceRoot = join(homedir(), "workspace");
const pythonLibsPath = join(workspaceRoot, ".pythonlibs", "bin");
if (!process.env.PATH?.includes(pythonLibsPath)) {
  process.env.PATH = `${pythonLibsPath}:${process.env.PATH || ""}`;
}

function discoverNixBin(pkgPattern: string): string | null {
  try {
    const nixStore = "/nix/store";
    const entries = readdirSync(nixStore);
    const matches = entries
      .filter((e) => e.includes(pkgPattern) && !e.includes("python") && !e.includes("-dist"))
      .sort()
      .reverse();
    for (const match of matches) {
      const binDir = `${nixStore}/${match}/bin`;
      if (existsSync(binDir)) return binDir;
    }
  } catch {}
  return null;
}

const ytDlpBinDir = discoverNixBin("yt-dlp");
if (ytDlpBinDir && !process.env.PATH?.includes(ytDlpBinDir)) {
  process.env.PATH = `${ytDlpBinDir}:${process.env.PATH || ""}`;
  logger.info({ ytDlpBinDir }, "Added yt-dlp to PATH");
}

const SEGMENT_DURATION = 60;
const MIN_ATEMPO = 0.8;
const MAX_ATEMPO = 2.0;

function isOpenAIConfigured(): boolean {
  const key = process.env.AI_INTEGRATIONS_OPENAI_API_KEY || "";
  return key.length > 10 && key !== "dummy";
}

const openai = new OpenAI({
  baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL || "https://api.openai.com/v1",
  apiKey: process.env.AI_INTEGRATIONS_OPENAI_API_KEY || "dummy",
});

const audioJobMap = new Map<string, string>();

export function getAudioPath(jobId: string): string | undefined {
  return audioJobMap.get(jobId);
}

export { EDGE_TTS_VOICES as TTS_VOICES };

export type TranslationEngine = "openai" | "google" | "pollinations";

interface ProcessOptions {
  jobId: string;
  videoUrl: string;
  startTime: number;
  voice: string;
  translationEngine?: TranslationEngine;
  forceAudioExtraction?: boolean;
}

interface WhisperSentence {
  start: number;
  end: number;
  text: string;
}

function cleanYouTubeUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") {
      return `https://youtu.be${u.pathname}`;
    }
    const newParams = new URLSearchParams();
    if (u.searchParams.has("v")) newParams.set("v", u.searchParams.get("v")!);
    u.search = newParams.toString();
    return u.toString();
  } catch {
    return url;
  }
}

function toHHMMSS(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
}

async function downloadAudioSegment(
  videoUrl: string,
  startTime: number,
  outputPath: string,
  cookiesArgs: string[]
): Promise<void> {
  const endTime = startTime + SEGMENT_DURATION + 2;
  const sectionArg = `*${toHHMMSS(startTime)}-${toHHMMSS(endTime)}`;
  const tmpOut = outputPath.replace(/\.mp3$/, "_seg.%(ext)s");
  const tmpMp3 = outputPath.replace(/\.mp3$/, "_seg.mp3");

  let lastErr: Error | null = null;
  let downloaded = false;

  for (const clientArgs of [
    ["--extractor-args", "youtube:player_client=mweb,android"],
    ["--extractor-args", "youtube:player_client=tv,ios"],
    [],
  ]) {
    try {
      await execFileAsync("yt-dlp", [
        "-f", "bestaudio[ext=m4a]/bestaudio/best",
        "-x", "--audio-format", "mp3", "--audio-quality", "5",
        "--download-sections", sectionArg,
        "--force-keyframes-at-cuts",
        "-o", tmpOut,
        "--no-playlist",
        "--no-check-certificates",
        "--no-part",
        ...clientArgs,
        ...cookiesArgs,
        videoUrl,
      ], { timeout: 120_000 });
      downloaded = true;
      break;
    } catch (e: any) {
      lastErr = e;
      logger.warn({ err: e?.message?.slice(0,200) }, "yt-dlp section download attempt failed");
    }
  }

  if (!downloaded) {
    logger.info("Falling back to full download + ffmpeg trim");
    const tmpFull = outputPath.replace(/\.mp3$/, "_full.%(ext)s");
    const tmpFullMp3 = outputPath.replace(/\.mp3$/, "_full.mp3");
    let fallbackErr: Error | null = null;

    for (const clientArgs of [
      ["--extractor-args", "youtube:player_client=mweb,android"],
      ["--extractor-args", "youtube:player_client=tv,ios"],
      [],
    ]) {
      try {
        await execFileAsync("yt-dlp", [
          "-f", "bestaudio[ext=m4a]/bestaudio/best",
          "-x", "--audio-format", "mp3", "--audio-quality", "5",
          "-o", tmpFull,
          "--no-playlist",
          "--no-check-certificates",
          "--no-part",
          ...clientArgs,
          ...cookiesArgs,
          videoUrl,
        ], { timeout: 300_000 });
        downloaded = true;
        break;
      } catch (e: any) {
        fallbackErr = e;
      }
    }

    if (!downloaded) {
      const msg = (fallbackErr?.message ?? "") + (((fallbackErr as any)?.stderr) ?? "") +
                  (lastErr?.message ?? "");
      if (msg.includes("Sign in") || msg.includes("bot") || msg.includes("403")) {
        throw new Error("يوتيوب يطلب تسجيل الدخول. يرجى إضافة الكوكيز من قسم 'كوكيز يوتيوب'.");
      }
      throw new Error(`فشل تنزيل الصوت: ${msg.slice(0, 200)}`);
    }

    await execFileAsync("ffmpeg", [
      "-ss", String(startTime),
      "-t", String(SEGMENT_DURATION),
      "-i", tmpFullMp3,
      "-ar", "16000", "-ac", "1",
      "-f", "mp3", "-y",
      outputPath,
    ], { timeout: 60_000 });

    try { await unlink(tmpFullMp3); } catch {}
    return;
  }

  await execFileAsync("ffmpeg", [
    "-i", tmpMp3,
    "-ar", "16000", "-ac", "1",
    "-f", "mp3", "-y",
    outputPath,
  ], { timeout: 60_000 });

  try { await unlink(tmpMp3); } catch {}
}

async function getAudioDuration(audioPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "quiet",
      "-print_format", "json",
      "-show_streams",
      audioPath,
    ], { timeout: 10_000 });
    const info = JSON.parse(stdout);
    const dur = parseFloat(info?.streams?.[0]?.duration ?? "0");
    return isNaN(dur) ? 0 : dur;
  } catch {
    return 0;
  }
}

async function applyAtempo(inputPath: string, rate: number, outputPath: string): Promise<void> {
  const clamped = Math.min(MAX_ATEMPO, Math.max(MIN_ATEMPO, rate));
  await execFileAsync("ffmpeg", [
    "-i", inputPath,
    "-filter:a", `atempo=${clamped.toFixed(4)}`,
    "-y", outputPath,
  ], { timeout: 30_000 });
}

async function concatAudioFiles(audioPaths: string[], outputPath: string): Promise<void> {
  if (audioPaths.length === 0) throw new Error("لا توجد ملفات صوتية للدمج");

  if (audioPaths.length === 1) {
    await execFileAsync("ffmpeg", [
      "-i", audioPaths[0],
      "-c:a", "libmp3lame", "-q:a", "5",
      "-y", outputPath,
    ], { timeout: 30_000 });
    return;
  }

  const listPath = outputPath + ".list.txt";
  const listContent = audioPaths.map(p => `file '${p}'`).join("\n");
  await writeFile(listPath, listContent, "utf8");

  await execFileAsync("ffmpeg", [
    "-f", "concat", "-safe", "0",
    "-i", listPath,
    "-c:a", "libmp3lame", "-q:a", "5",
    "-y", outputPath,
  ], { timeout: 60_000 });

  try { await unlink(listPath); } catch {}
}

const whisperScriptPath = join(
  workspaceRoot, "artifacts", "api-server", "src", "whisper_local.py"
);

let localWhisperReady = false;
const python3Bin = join(workspaceRoot, ".pythonlibs", "bin", "python3");

async function transcribeLocalWhisperJSON(
  audioPath: string,
  modelSize = "tiny"
): Promise<WhisperSentence[]> {
  const pyBin = existsSync(python3Bin) ? python3Bin : "python3";

  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      pyBin,
      [whisperScriptPath, audioPath, modelSize, "--json"],
      { timeout: 300_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = (err as any)?.code ?? 0;
        if (err && code !== 2) {
          reject(Object.assign(err, { stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      }
    );
  });

  if (stderr) logger.info({ stderr: stderr.slice(0, 800) }, "Whisper pipeline log");

  localWhisperReady = true;

  const raw = stdout.trim();
  if (!raw || raw === "[]") {
    throw new Error("لم يُكتشف كلام في هذا المقطع");
  }

  try {
    return JSON.parse(raw) as WhisperSentence[];
  } catch {
    throw new Error("خطأ في تحليل نتائج Whisper");
  }
}

async function translateWithGoogle(text: string): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t&q=${encodeURIComponent(text)}`;
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  });
  if (!response.ok) throw new Error(`Google Translate: ${response.status}`);
  const data = await response.json() as any[][];
  let result = "";
  if (Array.isArray(data?.[0])) {
    for (const part of data[0]) {
      if (Array.isArray(part) && part[0]) result += part[0];
    }
  }
  if (!result.trim()) throw new Error("Google Translate returned empty result");
  return result.trim();
}

async function translateWithPollinations(text: string): Promise<string> {
  const prompt = `Translate the following text to Arabic. Return only the Arabic translation:\n\n${text}`;
  const url = `https://text.pollinations.ai/${encodeURIComponent(prompt)}`;
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Pollinations: ${response.status}`);
  const result = await response.text();
  if (!result.trim()) throw new Error("Pollinations returned empty result");
  return result.trim();
}

async function translateWithOpenAI(text: string): Promise<string> {
  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: "You are a professional translator. Translate the given text to Arabic. Return only the translated text." },
      { role: "user", content: text },
    ],
    temperature: 0.3,
    max_tokens: 2048,
  });
  return response.choices[0]?.message?.content?.trim() ?? text;
}

async function translateText(
  text: string,
  engine: TranslationEngine,
  jobId: string
): Promise<string> {
  switch (engine) {
    case "google":
      return translateWithGoogle(text);
    case "pollinations":
      try {
        return await translateWithPollinations(text);
      } catch {
        logger.info({ jobId }, "Pollinations failed, falling back to Google");
        return translateWithGoogle(text);
      }
    case "openai":
    default:
      if (isOpenAIConfigured()) {
        return translateWithOpenAI(text);
      }
      return translateWithGoogle(text);
  }
}

export async function getVideoInfo(videoUrl: string): Promise<{ title: string | null }> {
  try {
    const safeUrl = cleanYouTubeUrl(videoUrl);
    const { stdout } = await execFileAsync("yt-dlp", [
      "--print", "%(title)s",
      "--no-playlist",
      "--no-check-certificates",
      "--socket-timeout", "10",
      safeUrl,
    ], { timeout: 20_000 });
    const title = stdout.trim();
    return { title: title || null };
  } catch {
    return { title: null };
  }
}

export async function processVideoSegment(options: ProcessOptions): Promise<void> {
  const {
    jobId,
    videoUrl,
    startTime,
    voice,
    translationEngine = "google",
  } = options;

  const tmpDir = await mkdtemp(join(tmpdir(), "vt-"));
  const audioInputPath = join(tmpDir, `${jobId}-input.mp3`);
  const audioOutputPath = join(tmpDir, `${jobId}-output.mp3`);

  const tempSentenceFiles: string[] = [];

  try {
    const cookiesAvailable = await hasCookies();
    const cookiesArgs = cookiesAvailable ? ["--cookies", getCookiesPath()] : [];
    const safeUrl = cleanYouTubeUrl(videoUrl);

    const engineLabel =
      translationEngine === "google"       ? "Google Translate" :
      translationEngine === "pollinations" ? "Pollinations AI"  : "OpenAI GPT";

    logger.info({ jobId, startTime, translationEngine }, "Starting per-sentence processing");

    // ── Step 1: تنزيل الصوت ──────────────────────────────────────────────────

    updateJob(jobId, { status: "processing", progress: "⬇️ تنزيل الصوت من الفيديو..." });
    await downloadAudioSegment(safeUrl, startTime, audioInputPath, cookiesArgs);
    if (!existsSync(audioInputPath)) throw new Error("فشل تنزيل الصوت");

    // ── Step 2: Whisper → جمل مع توقيتات ────────────────────────────────────

    const firstRun = !localWhisperReady;
    updateJob(jobId, {
      progress: firstRun
        ? "🎙️ تحميل نموذج Whisper (مرة واحدة فقط)..."
        : "🎙️ تحليل الصوت وتقطيعه إلى جمل (VAD → Whisper)..."
    });

    const whisperSentences = await transcribeLocalWhisperJSON(audioInputPath, "tiny");

    if (whisperSentences.length === 0) {
      throw new Error("لم يُكتشف كلام في هذا المقطع");
    }

    logger.info({ jobId, sentenceCount: whisperSentences.length }, "Whisper sentences");
    const transcript = whisperSentences.map(s => s.text).join(" ");
    updateJob(jobId, { transcript, progress: `🌍 ترجمة ${whisperSentences.length} جملة (${engineLabel})...` });

    // ── Step 3: ترجمة وتوليد صوت لكل جملة ─────────────────────────────────

    const storedSentences: StoredSentence[] = [];
    const sentenceAudioPaths: string[] = [];
    let cumulativeAudioTime = 0;
    const allTranslations: string[] = [];

    for (let i = 0; i < whisperSentences.length; i++) {
      const ws = whisperSentences[i];
      const originalDuration = Math.max(0.1, ws.end - ws.start);

      updateJob(jobId, {
        progress: `🌍 ترجمة الجملة ${i + 1}/${whisperSentences.length}...`,
      });

      const arabicText = await translateText(ws.text, translationEngine, jobId);
      allTranslations.push(arabicText);

      updateJob(jobId, {
        progress: `🔊 توليد الصوت للجملة ${i + 1}/${whisperSentences.length}...`,
      });

      const ttsRaw = join(tmpDir, `${jobId}-s${i}-raw.mp3`);
      const ttsAdjusted = join(tmpDir, `${jobId}-s${i}-adj.mp3`);
      tempSentenceFiles.push(ttsRaw, ttsAdjusted);

      try {
        await synthesizeEdgeTTS(arabicText, voice, 1.0, ttsRaw);
      } catch (ttsErr: any) {
        logger.warn({ jobId, i, err: ttsErr?.message }, "TTS sentence failed, skipping");
        continue;
      }

      if (!existsSync(ttsRaw)) continue;

      const ttsDuration = await getAudioDuration(ttsRaw);
      if (ttsDuration <= 0) continue;

      // ── حساب سرعة التشغيل: atempo = T_tts / T_original ─────────────────
      // إذا TTS أطول من الأصل → نسرّع (atempo > 1)
      // إذا TTS أقصر من الأصل → نبطئ (atempo < 1)
      const rawAtempo = ttsDuration / originalDuration;
      const clampedAtempo = Math.min(MAX_ATEMPO, Math.max(MIN_ATEMPO, rawAtempo));

      logger.info(
        { jobId, sentence: i, originalDuration, ttsDuration, rawAtempo, clampedAtempo },
        "Per-sentence atempo"
      );

      let finalAudioPath = ttsRaw;

      if (Math.abs(clampedAtempo - 1.0) > 0.04) {
        try {
          await applyAtempo(ttsRaw, clampedAtempo, ttsAdjusted);
          if (existsSync(ttsAdjusted)) {
            finalAudioPath = ttsAdjusted;
          }
        } catch (atempoErr: any) {
          logger.warn({ jobId, i, err: atempoErr?.message }, "atempo failed, using raw");
        }
      }

      const finalDuration = await getAudioDuration(finalAudioPath);

      storedSentences.push({
        videoStart: ws.start,
        videoEnd: ws.end,
        arabicText,
        audioStart: cumulativeAudioTime,
        audioEnd: cumulativeAudioTime + finalDuration,
      });

      cumulativeAudioTime += finalDuration;
      sentenceAudioPaths.push(finalAudioPath);
    }

    if (sentenceAudioPaths.length === 0) {
      throw new Error("فشل توليد الصوت لجميع الجمل");
    }

    // ── Step 4: دمج كل الجمل في ملف واحد ───────────────────────────────────

    updateJob(jobId, { progress: `🔗 دمج ${sentenceAudioPaths.length} جملة في ملف واحد...` });
    await concatAudioFiles(sentenceAudioPaths, audioOutputPath);

    if (!existsSync(audioOutputPath)) throw new Error("فشل دمج الصوت");

    const totalDuration = await getAudioDuration(audioOutputPath);
    const translation = allTranslations.join(" ");

    audioJobMap.set(jobId, audioOutputPath);
    updateJob(jobId, {
      status: "completed",
      progress: `✅ اكتمل — ${storedSentences.length} جملة جاهزة للتشغيل`,
      translation,
      suggestedRate: 1.0,
      audioDurationSec: totalDuration,
      sentences: storedSentences,
    });

    logger.info({ jobId, sentences: storedSentences.length, totalDuration }, "Processing complete");

  } catch (err: any) {
    const msg = err?.message || "خطأ غير معروف";
    logger.error({ jobId, err: msg }, "Processing failed");
    updateJob(jobId, {
      status: "failed",
      progress: `❌ ${msg}`,
      error: msg,
    });
  } finally {
    try {
      if (existsSync(audioInputPath)) await unlink(audioInputPath);
    } catch {}
    for (const f of tempSentenceFiles) {
      try { if (existsSync(f)) await unlink(f); } catch {}
    }
  }
}
