import { Router, type IRouter } from "express";
import { createReadStream, existsSync } from "fs";
import { logger } from "../../lib/logger.js";
import { createJob, getJob } from "./jobs.js";
import { processVideoSegment, getAudioPath, TTS_VOICES } from "./processor.js";
import { saveCookies, deleteCookies, hasCookies } from "./cookies.js";

const router: IRouter = Router();

router.get("/translate/models", (_req, res) => {
  res.json({ voices: TTS_VOICES });
});

router.get("/translate/cookies/status", async (_req, res) => {
  const has = await hasCookies();
  res.json({ hasCookies: has });
});

router.post("/translate/cookies", async (req, res) => {
  const { cookies } = req.body as { cookies?: string };
  if (!cookies || typeof cookies !== "string" || cookies.trim().length < 10) {
    res.status(400).json({ error: "يرجى تقديم محتوى الكوكيز" });
    return;
  }
  try {
    await saveCookies(cookies.trim());
    res.json({ success: true, message: "تم حفظ الكوكيز بنجاح ✅" });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || "فشل حفظ الكوكيز" });
  }
});

router.delete("/translate/cookies", async (_req, res) => {
  await deleteCookies();
  res.json({ success: true, message: "تم حذف الكوكيز" });
});

router.post("/translate/process", async (req, res) => {
  const { videoUrl, startTime, voice, translationEngine } = req.body as {
    videoUrl?: string;
    startTime?: number;
    voice?: string;
    translationEngine?: string;
  };

  if (!videoUrl || typeof videoUrl !== "string" || videoUrl.trim().length < 5) {
    res.status(400).json({ error: "validation_error", message: "videoUrl مطلوب" });
    return;
  }
  if (typeof startTime !== "number" || isNaN(startTime) || startTime < 0) {
    res.status(400).json({ error: "validation_error", message: "startTime يجب أن يكون رقماً موجباً" });
    return;
  }
  if (!voice || typeof voice !== "string") {
    res.status(400).json({ error: "validation_error", message: "voice مطلوب" });
    return;
  }

  const job = createJob(startTime);
  logger.info({ jobId: job.jobId, videoUrl: videoUrl.slice(0, 60), startTime }, "Job created");

  processVideoSegment({
    jobId: job.jobId,
    videoUrl: videoUrl.trim(),
    startTime,
    voice,
    translationEngine: (translationEngine as any) || "google",
  }).catch(() => {});

  res.json({ jobId: job.jobId, status: job.status, message: "بدأت المعالجة" });
});

router.get("/translate/status/:jobId", (req, res) => {
  const { jobId } = req.params;
  if (!jobId || typeof jobId !== "string") {
    res.status(400).json({ error: "validation_error", message: "jobId غير صالح" });
    return;
  }

  const job = getJob(jobId);
  if (!job) {
    res.status(404).json({ error: "not_found", message: "المهمة غير موجودة" });
    return;
  }

  res.json({
    jobId: job.jobId,
    status: job.status,
    progress: job.progress,
    audioUrl: job.status === "completed" ? `/api/translate/audio/${job.jobId}` : null,
    transcript: job.transcript,
    translation: job.translation,
    error: job.error,
    startTime: job.startTime,
    suggestedRate: job.suggestedRate ?? null,
    audioDurationSec: job.audioDurationSec ?? null,
    sentences: job.sentences ?? null,
    currentSentenceIdx: job.currentSentenceIdx ?? null,
  });
});

router.get("/translate/audio/:jobId", (req, res) => {
  const { jobId } = req.params;
  if (!jobId) {
    res.status(400).json({ error: "validation_error", message: "jobId مطلوب" });
    return;
  }

  const audioPath = getAudioPath(jobId);
  if (!audioPath || !existsSync(audioPath)) {
    res.status(404).json({ error: "not_found", message: "الصوت غير متوفر" });
    return;
  }

  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "no-cache");
  createReadStream(audioPath).pipe(res);
});

export default router;
