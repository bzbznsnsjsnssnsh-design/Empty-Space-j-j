import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, unlink, readFile, writeFile } from "fs/promises";
import { tmpdir, homedir } from "os";
import { join } from "path";
import { existsSync } from "fs";
import { readdirSync } from "fs";
import { createReadStream } from "fs";
import { logger } from "../../lib/logger.js";
import { updateJob, type Sentence } from "./jobs.js";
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
const MAX_SENTENCES = 60;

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

    try { await unlink(tmpFullMp3); } catch { }
    return;
  }

  await execFileAsync("ffmpeg", [
    "-i", tmpMp3,
    "-ar", "16000", "-ac", "1",
    "-f", "mp3", "-y",
    outputPath,
  ], { timeout: 60_000 });

  try { await unlink(tmpMp3); } catch { }
}

// ─── Audio duration ───────────────────────────────────────────────────────────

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

// ─── Silence generation ───────────────────────────────────────────────────────

async function makeSilence(duration: number, outputPath: string): Promise<void> {
  if (duration <= 0) return;
  await execFileAsync("ffmpeg", [
    "-f", "lavfi",
    "-i", "anullsrc=r=22050:cl=mono",
    "-t", String(Math.max(0.01, duration)),
    "-q:a", "9",
    "-acodec", "libmp3lame",
    "-y", outputPath,
  ], { timeout: 15_000 });
}

// ─── Audio concatenation ──────────────────────────────────────────────────────

async function concatAudios(parts: string[], outputPath: string): Promise<void> {
  if (parts.length === 0) {
    await makeSilence(SEGMENT_DURATION, outputPath);
    return;
  }
  if (parts.length === 1) {
    await execFileAsync("ffmpeg", ["-i", parts[0], "-y", outputPath], { timeout: 30_000 });
    return;
  }
  const listFile = outputPath.replace(/\.mp3$/, "_list.txt");
  const fileContent = parts.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join("\n");
  await writeFile(listFile, fileContent, "utf-8");
  await execFileAsync("ffmpeg", [
    "-f", "concat",
    "-safe", "0",
    "-i", listFile,
    "-c", "copy",
    "-y", outputPath,
  ], { timeout: 60_000 });
  await unlink(listFile).catch(() => {});
}

// ─── Per-sentence atempo adjustment ──────────────────────────────────────────

async function adjustSentenceAudio(
  inputPath: string,
  originalDuration: number,
  outputPath: string
): Promise<number> {
  const ttsDuration = await getAudioDuration(inputPath);
  if (ttsDuration <= 0 || originalDuration <= 0) {
    await execFileAsync("ffmpeg", ["-i", inputPath, "-y", outputPath], { timeout: 30_000 });
    return 1.0;
  }

  // atempo = ttsDuration / originalDuration → speeds up or slows down to match original timing
  const rawAtempo = ttsDuration / originalDuration;
  const atempo = Math.min(MAX_ATEMPO, Math.max(MIN_ATEMPO, rawAtempo));

  if (Math.abs(atempo - 1.0) < 0.05) {
    // No significant adjustment needed
    await execFileAsync("ffmpeg", ["-i", inputPath, "-y", outputPath], { timeout: 30_000 });
    return atempo;
  }

  await execFileAsync("ffmpeg", [
    "-i", inputPath,
    "-filter:a", `atempo=${atempo.toFixed(4)}`,
    "-y", outputPath,
  ], { timeout: 30_000 });

  return atempo;
}

// ─── Whisper local ────────────────────────────────────────────────────────────

const whisperScriptPath = join(
  workspaceRoot, "artifacts", "api-server", "src", "whisper_local.py"
);

let localWhisperReady = false;
// .pythonlibs is created by uv/pip in the workspace root when Python packages are installed
const python3Bin = join(workspaceRoot, ".pythonlibs", "bin", "python3");

interface WhisperSentence {
  start: number;
  end: number;
  text: string;
}

async function transcribeLocalWhisper(
  audioPath: string,
  modelSize = "tiny"
): Promise<WhisperSentence[]> {
  const pyBin = existsSync(python3Bin) ? python3Bin : "python3";

  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      pyBin,
      [whisperScriptPath, audioPath, modelSize],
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

  const text = stdout.trim();
  if (!text) {
    throw new Error("لم يُكتشف كلام في هذا المقطع — جرّب مقطعاً آخر");
  }

  try {
    const parsed = JSON.parse(text);
    const sentences: WhisperSentence[] = parsed.sentences ?? [];
    if (sentences.length === 0) {
      throw new Error("لم يُكتشف كلام في هذا المقطع");
    }
    localWhisperReady = true;
    return sentences;
  } catch (e: any) {
    if (e.message.includes("لم يُكتشف")) throw e;
    throw new Error("خطأ في تحليل نتيجة Whisper");
  }
}

async function transcribeWithWhisperAPI(audioPath: string): Promise<WhisperSentence[]> {
  const stream = createReadStream(audioPath) as any;
  stream.path = audioPath;
  const response = await openai.audio.transcriptions.create({
    file: stream,
    model: "gpt-4o-mini-transcribe",
    language: "en",
    response_format: "verbose_json",
  } as any);

  const data = response as any;
  if (data?.segments && Array.isArray(data.segments)) {
    return data.segments.map((s: any) => ({
      start: s.start ?? 0,
      end: s.end ?? 0,
      text: (s.text ?? "").trim(),
    })).filter((s: WhisperSentence) => s.text.length > 0);
  }

  // Fallback: treat entire response as one sentence
  const text = (data.text ?? "").trim();
  if (!text) throw new Error("لم يُكتشف كلام في هذا المقطع");
  return [{ start: 0, end: SEGMENT_DURATION, text }];
}

// ─── Translation engines ──────────────────────────────────────────────────────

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
  openAIConfigured: boolean
): Promise<string> {
  switch (engine) {
    case "google":
      return translateWithGoogle(text);
    case "pollinations":
      try {
        return await translateWithPollinations(text);
      } catch {
        return translateWithGoogle(text);
      }
    case "openai":
    default:
      if (openAIConfigured) return translateWithOpenAI(text);
      return translateWithGoogle(text);
  }
}

// ─── Main per-sentence pipeline ───────────────────────────────────────────────

export async function processVideoSegment(options: ProcessOptions): Promise<void> {
  const {
    jobId,
    videoUrl,
    startTime,
    voice,
    translationEngine = "google",
  } = options;

  let audioInputPath = "";
  const tmpFiles: string[] = [];

  try {
    const cookiesAvailable = await hasCookies();
    const cookiesArgs = cookiesAvailable ? ["--cookies", getCookiesPath()] : [];
    const safeUrl = cleanYouTubeUrl(videoUrl);
    const openAIConfigured = isOpenAIConfigured();

    const engineLabel =
      translationEngine === "google"       ? "Google Translate" :
      translationEngine === "pollinations" ? "Pollinations AI"  : "OpenAI GPT";

    logger.info({ jobId, startTime, translationEngine, openAIConfigured }, "Starting per-sentence processing");

    const tmpDir = await mkdtemp(join(tmpdir(), "vt-"));

    audioInputPath = join(tmpDir, `${jobId}-input.mp3`);
    const audioOutputPath = join(tmpDir, `${jobId}-output.mp3`);
    tmpFiles.push(audioInputPath, audioOutputPath);

    // ── Step 1: تنزيل الصوت ──────────────────────────────────────────────────

    updateJob(jobId, { status: "processing", progress: "⬇️ تنزيل الصوت من الفيديو..." });
    await downloadAudioSegment(safeUrl, startTime, audioInputPath, cookiesArgs);
    if (!existsSync(audioInputPath)) throw new Error("فشل تنزيل الصوت");

    // ── Step 2: تحويل الصوت إلى جمل بتوقيتات ────────────────────────────────

    const firstRun = !localWhisperReady;
    updateJob(jobId, {
      progress: firstRun
        ? "🎙️ تحميل نموذج Whisper (مرة واحدة فقط)..."
        : "🎙️ تحويل الصوت إلى جمل (VAD → Whisper)..."
    });

    let rawSentences: WhisperSentence[];
    if (openAIConfigured) {
      rawSentences = await transcribeWithWhisperAPI(audioInputPath);
    } else {
      rawSentences = await transcribeLocalWhisper(audioInputPath, "tiny");
    }

    // Limit to MAX_SENTENCES
    const sentences = rawSentences.slice(0, MAX_SENTENCES);

    if (sentences.length === 0) {
      throw new Error("لم يتم اكتشاف جمل في هذا المقطع");
    }

    logger.info({ jobId, sentenceCount: sentences.length }, "Got sentences from Whisper");

    // ── Step 3: معالجة كل جملة (ترجمة + TTS + ضبط السرعة) ──────────────────

    const processedSentences: Sentence[] = [];
    const audioParts: string[] = [];
    let cursor = 0; // current position in segment (seconds)

    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i];
      const sentenceStart = s.start; // relative to segment
      const sentenceEnd = s.end;
      const originalDuration = Math.max(0.1, sentenceEnd - sentenceStart);

      updateJob(jobId, {
        progress: `⚡ معالجة الجملة ${i + 1}/${sentences.length}: "${s.text.slice(0, 40)}..."`,
        currentSentenceIdx: i,
      });

      // ── ترجمة الجملة ────────────────────────────────────────────────────────

      let arabic = "";
      try {
        arabic = await translateText(s.text, translationEngine, openAIConfigured);
      } catch (err: any) {
        arabic = s.text; // fallback to original if translation fails
        logger.warn({ err: err?.message, sentence: i }, "Translation failed, using original");
      }

      // ── توليد الصوت العربي ──────────────────────────────────────────────────

      const ttsPath = join(tmpDir, `s${i}_tts.mp3`);
      const adjPath = join(tmpDir, `s${i}_adj.mp3`);
      tmpFiles.push(ttsPath, adjPath);

      let atempo = 1.0;
      try {
        await synthesizeEdgeTTS(arabic, voice, 1.0, ttsPath);

        // ── ضبط السرعة بـ ffmpeg atempo ─────────────────────────────────────

        atempo = await adjustSentenceAudio(ttsPath, originalDuration, adjPath);

        logger.info({
          jobId,
          sentence: i,
          originalDuration: originalDuration.toFixed(2),
          atempo: atempo.toFixed(3),
        }, "Sentence processed");

      } catch (err: any) {
        logger.warn({ err: err?.message, sentence: i }, "TTS/adjust failed, using silence");
        await makeSilence(originalDuration, adjPath);
      }

      // ── إضافة الصمت قبل الجملة إذا لزم ─────────────────────────────────────

      if (sentenceStart > cursor + 0.05) {
        const silDur = sentenceStart - cursor;
        const silPath = join(tmpDir, `sil_${i}_before.mp3`);
        tmpFiles.push(silPath);
        try {
          await makeSilence(silDur, silPath);
          audioParts.push(silPath);
        } catch { /* ignore */ }
      }

      audioParts.push(adjPath);
      cursor = sentenceEnd;

      // ── تحديث قائمة الجمل المعالجة (تقدمية فورية) ───────────────────────────

      processedSentences.push({
        start: startTime + sentenceStart,
        end: startTime + sentenceEnd,
        text: s.text,
        arabic,
      });

      updateJob(jobId, { sentences: [...processedSentences] });
    }

    // ── الصمت النهائي لإكمال الـ 60 ثانية ────────────────────────────────────

    const totalSegDur = SEGMENT_DURATION;
    if (cursor < totalSegDur - 0.1) {
      const silPath = join(tmpDir, "sil_end.mp3");
      tmpFiles.push(silPath);
      try {
        await makeSilence(totalSegDur - cursor, silPath);
        audioParts.push(silPath);
      } catch { /* ignore */ }
    }

    // ── Step 4: دمج جميع أجزاء الصوت ────────────────────────────────────────

    updateJob(jobId, { progress: "🔊 تجميع الصوت النهائي..." });

    await concatAudios(audioParts, audioOutputPath);

    if (!existsSync(audioOutputPath)) {
      throw new Error("فشل تجميع الصوت");
    }

    const audioDurationSec = await getAudioDuration(audioOutputPath);

    audioJobMap.set(jobId, audioOutputPath);

    updateJob(jobId, {
      status: "completed",
      progress: `✅ اكتمل! ${sentences.length} جملة مترجمة ومزامنة`,
      suggestedRate: 1.0,
      audioDurationSec,
      sentences: processedSentences,
      currentSentenceIdx: null,
      transcript: sentences.map(s => s.text).join(" "),
      translation: processedSentences.map(s => s.arabic).join(" "),
    });

    logger.info({ jobId, sentenceCount: sentences.length, audioDurationSec }, "Processing complete");

  } catch (err: any) {
    const msg = err?.message || "خطأ غير معروف";
    logger.error({ jobId, err: msg }, "Processing failed");
    updateJob(jobId, {
      status: "failed",
      progress: `❌ ${msg}`,
      error: msg,
    });
  } finally {
    // Clean up input only; output is kept for streaming
    try {
      if (audioInputPath && existsSync(audioInputPath)) await unlink(audioInputPath);
    } catch { }
    // Clean up temp TTS/adj files
    for (const f of tmpFiles) {
      if (f !== audioInputPath && f.endsWith(".mp3") && !f.endsWith("-output.mp3")) {
        await unlink(f).catch(() => {});
      }
    }
  }
}
