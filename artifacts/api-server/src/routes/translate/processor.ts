import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, unlink, readFile } from "fs/promises";
import { tmpdir, homedir } from "os";
import { join } from "path";
import { existsSync } from "fs";
import { readdirSync } from "fs";
import { createReadStream } from "fs";
import { logger } from "../../lib/logger.js";
import { updateJob } from "./jobs.js";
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
const MIN_AUTO_RATE = 1.0;
const MAX_AUTO_RATE = 2.0;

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

function parseVTTTime(ts: string): number {
  const clean = ts.trim().replace(/[^\d:.]/g, "");
  const parts = clean.split(":");
  if (parts.length === 2) return parseInt(parts[0]) * 60 + parseFloat(parts[1]);
  if (parts.length === 3) return parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseFloat(parts[2]);
  return 0;
}

function parseVTTForTimeRange(content: string, start: number, end: number): string {
  const seen = new Set<string>();
  const texts: string[] = [];
  const lines = content.split("\n");
  let inRange = false;
  for (const line of lines) {
    const tsMatch = line.match(/(\d{1,2}:\d{2}[:.]\d{2,3})\s+-->\s+(\d{1,2}:\d{2}[:.]\d{2,3})/);
    if (tsMatch) {
      const blockStart = parseVTTTime(tsMatch[1].replace(",", "."));
      const blockEnd   = parseVTTTime(tsMatch[2].replace(",", "."));
      inRange = blockStart < end && blockEnd > start;
      continue;
    }
    if (inRange) {
      const trimmed = line.trim();
      if (
        trimmed &&
        !trimmed.startsWith("WEBVTT") &&
        !trimmed.startsWith("NOTE") &&
        !trimmed.startsWith("Kind:") &&
        !trimmed.startsWith("Language:") &&
        !/^\d+$/.test(trimmed)
      ) {
        const clean = trimmed
          .replace(/<\d{2}:\d{2}:\d{2}\.\d+>/g, "")
          .replace(/<\/?c>/g, "")
          .replace(/<[^>]+>/g, "")
          .trim();
        if (clean && clean !== "[Music]" && clean !== "[Applause]" && !seen.has(clean)) {
          seen.add(clean);
          texts.push(clean);
        }
      }
    }
  }
  return texts.join(" ").replace(/\s+/g, " ").trim();
}

async function getYouTubeCaptions(
  videoUrl: string,
  startTime: number,
  cookiesArgs: string[]
): Promise<string | null> {
  const tmpDir = await mkdtemp(join(tmpdir(), "vt-caps-"));
  const outputTemplate = join(tmpDir, "caps");
  try {
    await execFileAsync("yt-dlp", [
      "--write-subs",
      "--write-auto-subs",
      "--sub-lang", "en,en-US,en-GB",
      "--sub-format", "vtt",
      "--skip-download",
      "--no-playlist",
      "--no-check-certificates",
      "-o", outputTemplate,
      ...cookiesArgs,
      videoUrl,
    ], { timeout: 90_000 });

    let vttContent = "";
    try {
      const files = readdirSync(tmpDir);
      const vttFile = files.find(f => f.endsWith(".vtt"));
      if (vttFile) {
        vttContent = await readFile(join(tmpDir, vttFile), "utf8");
        logger.info({ vttFile, chars: vttContent.length }, "VTT file downloaded");
      }
    } catch { /* ignore */ }

    if (vttContent) {
      const text = parseVTTForTimeRange(vttContent, startTime, startTime + SEGMENT_DURATION);
      if (text.trim().length > 5) {
        logger.info({ chars: text.length }, "Got YouTube captions");
        return text.trim();
      }
    }
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Caption extraction failed");
  } finally {
    try {
      const files = readdirSync(tmpDir);
      for (const f of files) await unlink(join(tmpDir, f)).catch(() => {});
    } catch { /* ignore */ }
  }
  return null;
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
  const endTime = startTime + SEGMENT_DURATION + 2; // +2s buffer
  const sectionArg = `*${toHHMMSS(startTime)}-${toHHMMSS(endTime)}`;
  const tmpOut = outputPath.replace(/\.mp3$/, "_seg.%(ext)s");
  const tmpMp3 = outputPath.replace(/\.mp3$/, "_seg.mp3");

  let lastErr: Error | null = null;
  let downloaded = false;

  // Try with --download-sections first (fast, only downloads the needed segment)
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

  // Fallback: download full audio then trim with ffmpeg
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

    // Trim with ffmpeg
    await execFileAsync("ffmpeg", [
      "-ss", String(startTime),
      "-t", String(SEGMENT_DURATION),
      "-i", tmpFullMp3,
      "-ar", "16000", "-ac", "1",
      "-f", "mp3", "-y",
      outputPath,
    ], { timeout: 60_000 });

    try { await unlink(tmpFullMp3); } catch { /* ignore */ }
    return;
  }

  // Re-encode the section-downloaded file to standard mono 16khz mp3
  await execFileAsync("ffmpeg", [
    "-i", tmpMp3,
    "-ar", "16000", "-ac", "1",
    "-f", "mp3", "-y",
    outputPath,
  ], { timeout: 60_000 });

  try { await unlink(tmpMp3); } catch { /* ignore */ }
}

// ─── Measure audio duration using ffprobe ────────────────────────────────────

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

// ─── Calculate suggested playback rate for A/V sync ─────────────────────────

function calcSuggestedRate(audioDurationSec: number, segmentDuration = SEGMENT_DURATION): number {
  if (audioDurationSec <= 0) return 1.0;
  const rate = audioDurationSec / segmentDuration;
  return Math.min(MAX_AUTO_RATE, Math.max(MIN_AUTO_RATE, Math.round(rate * 10) / 10));
}

// ─── Local Whisper pipeline ───────────────────────────────────────────────────

const whisperScriptPath = join(
  workspaceRoot, "artifacts", "api-server", "src", "whisper_local.py"
);

let localWhisperReady = false;

const python3Bin = join(workspaceRoot, ".pythonlibs", "bin", "python3");

async function transcribeLocalWhisper(audioPath: string, modelSize = "tiny"): Promise<string> {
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
  if (!text || text === "[no speech detected]") {
    throw new Error("لم يُكتشف كلام في هذا المقطع — جرّب مقطعاً آخر أو وضع 'ترجمات يوتيوب'");
  }
  localWhisperReady = true;
  return text;
}

// ─── Cloud Whisper ────────────────────────────────────────────────────────────

async function transcribeWithWhisperAPI(audioPath: string): Promise<string> {
  const stream = createReadStream(audioPath) as any;
  stream.path = audioPath;
  const response = await openai.audio.transcriptions.create({
    file: stream,
    model: "gpt-4o-mini-transcribe",
    language: "en",
  });
  return response.text;
}

async function transcribeAudio(audioPath: string, onProgress: (msg: string) => void): Promise<string> {
  if (isOpenAIConfigured()) {
    onProgress("🎙️ تحويل الصوت إلى نص (Whisper API)...");
    return transcribeWithWhisperAPI(audioPath);
  }
  const firstRun = !localWhisperReady;
  onProgress(
    firstRun
      ? "🎙️ تحميل نموذج Whisper محلي (مرة واحدة فقط)..."
      : "🎙️ تحويل الصوت إلى نص (VAD → Whisper → تنظيف)..."
  );
  return transcribeLocalWhisper(audioPath, "tiny");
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

// ─── Main segment processor ───────────────────────────────────────────────────

export async function processVideoSegment(options: ProcessOptions): Promise<void> {
  const {
    jobId,
    videoUrl,
    startTime,
    voice,
    translationEngine = "google",
    forceAudioExtraction = false,
  } = options;

  let audioInputPath = "";
  let audioOutputPath = "";

  try {
    const cookiesAvailable = await hasCookies();
    const cookiesArgs = cookiesAvailable ? ["--cookies", getCookiesPath()] : [];
    const safeUrl = cleanYouTubeUrl(videoUrl);
    const openAIConfigured = isOpenAIConfigured();

    const tmpDir = await mkdtemp(join(tmpdir(), "vt-"));
    audioInputPath = join(tmpDir, `${jobId}-input.mp3`);
    audioOutputPath = join(tmpDir, `${jobId}-output.mp3`);

    const engineLabel =
      translationEngine === "google"       ? "Google Translate" :
      translationEngine === "pollinations" ? "Pollinations AI"  : "OpenAI GPT";

    logger.info({ jobId, startTime, translationEngine, openAIConfigured, forceAudioExtraction }, "Starting video processing");

    let transcript = "";

    // ── Step 1: استخراج النص ──────────────────────────────────────────────────

    if (forceAudioExtraction) {
      updateJob(jobId, { status: "processing", progress: "⬇️ تنزيل الصوت من الفيديو..." });
      await downloadAudioSegment(safeUrl, startTime, audioInputPath, cookiesArgs);
      if (!existsSync(audioInputPath)) throw new Error("فشل تنزيل الصوت");

      transcript = await transcribeAudio(audioInputPath, (msg) => {
        updateJob(jobId, { progress: msg });
      });

    } else {
      updateJob(jobId, { status: "processing", progress: "⬇️ استخراج الترجمات التلقائية من يوتيوب..." });
      transcript = await getYouTubeCaptions(safeUrl, startTime, cookiesArgs) ?? "";

      if (!transcript) {
        logger.info({ jobId }, "No captions found, falling back to advanced Whisper pipeline");
        updateJob(jobId, { progress: "⬇️ لا توجد ترجمات، جاري تنزيل الصوت وتحليله..." });
        await downloadAudioSegment(safeUrl, startTime, audioInputPath, cookiesArgs);
        if (!existsSync(audioInputPath)) throw new Error("فشل تنزيل الصوت");

        transcript = await transcribeAudio(audioInputPath, (msg) => {
          updateJob(jobId, { progress: msg });
        });
      }
    }

    if (!transcript || transcript.trim().length < 3) {
      throw new Error("لم يتم اكتشاف كلام في هذا المقطع");
    }

    // ── Step 2: الترجمة ───────────────────────────────────────────────────────

    updateJob(jobId, { transcript, progress: `🌍 ترجمة النص إلى العربية (${engineLabel})...` });
    logger.info({ jobId, transcript: transcript.slice(0, 100) }, "Translating");

    let translation = "";
    switch (translationEngine) {
      case "google":
        translation = await translateWithGoogle(transcript);
        break;
      case "pollinations":
        try {
          translation = await translateWithPollinations(transcript);
        } catch {
          logger.info({ jobId }, "Pollinations failed, falling back to Google");
          translation = await translateWithGoogle(transcript);
        }
        break;
      case "openai":
      default:
        if (openAIConfigured) {
          translation = await translateWithOpenAI(transcript);
        } else {
          translation = await translateWithGoogle(transcript);
        }
        break;
    }

    if (!translation.trim()) throw new Error("فشلت الترجمة: نتيجة فارغة");

    // ── Step 3: توليد الصوت العربي ────────────────────────────────────────────

    updateJob(jobId, { translation, progress: "🔊 توليد الصوت العربي (Edge TTS)..." });
    logger.info({ jobId }, "Generating Arabic TTS");

    await synthesizeEdgeTTS(translation, voice, 1.0, audioOutputPath);

    if (!existsSync(audioOutputPath)) throw new Error("فشل توليد الصوت");

    // ── Step 4: حساب سرعة التشغيل التلقائية ─────────────────────────────────

    const audioDurationSec = await getAudioDuration(audioOutputPath);
    const suggestedRate = calcSuggestedRate(audioDurationSec, SEGMENT_DURATION);

    logger.info(
      { jobId, audioDurationSec, segmentDuration: SEGMENT_DURATION, suggestedRate },
      "Auto-speed calculated"
    );

    audioJobMap.set(jobId, audioOutputPath);
    updateJob(jobId, {
      status: "completed",
      progress: "✅ اكتمل! جاهز للتشغيل",
      suggestedRate,
      audioDurationSec,
    });
    logger.info({ jobId }, "Processing complete");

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
      if (audioInputPath && existsSync(audioInputPath)) await unlink(audioInputPath);
    } catch { /* ignore */ }
  }
}
