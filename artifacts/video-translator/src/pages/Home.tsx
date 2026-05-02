import { useState, useEffect, useRef, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem,
  SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  useYouTubePlayer, YT_STATE, type YTPlayer,
} from "@/hooks/use-youtube-player";
import {
  Play, Square, Cookie, ChevronDown, ChevronUp, Trash2,
  Loader2, Volume2, CheckCircle2, Layers,
} from "lucide-react";

/* ── Constants ───────────────────────────────────────────────── */
const API_BASE         = "/api";
const SEGMENT_DURATION = 60;
const POLL_MS          = 600;
const SYNC_THRESHOLD   = 0.4;
const SEEK_JUMP_THRESH = 1.2;
const PREFETCH_BEFORE  = 20;

// Buffer A: 0–60  |  Buffer B: 59–119  |  Buffer C: 118–178  (1s overlap)
const BUFFER_STEP    = 59;
const BUFFER_OVERLAP = 1;

/* ── Types ───────────────────────────────────────────────────── */
interface Sentence { start: number; end: number; text: string; arabic: string; }

interface SegJob {
  jobId:            string;
  status:           "processing" | "completed" | "failed";
  audioUrl:         string | null;
  progress:         string;
  suggestedRate:    number | null;
  audioDurationSec: number | null;
  sentences:        Sentence[];
}

type TranslationEngine = "openai" | "google" | "pollinations";
interface TtsVoice { id: string; name: string; lang: string; }

/* ── Helpers ─────────────────────────────────────────────────── */
function fmt(s: number) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}
function segLabel(start: number) { return `${fmt(start)} – ${fmt(start + SEGMENT_DURATION)}`; }

function getSegStart(videoTime: number): number {
  return Math.floor(videoTime / BUFFER_STEP) * BUFFER_STEP;
}

function extractVideoId(url: string): string | null {
  try {
    const match = url.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([^&?\n]+)/);
    return match ? match[1] : null;
  } catch { return null; }
}

/* ── API ─────────────────────────────────────────────────────── */
async function postProcess(
  videoUrl: string, startTime: number, voice: string,
  engine: TranslationEngine
): Promise<string> {
  const r = await fetch(`${API_BASE}/translate/process`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoUrl, startTime, voice, translationEngine: engine, forceAudioExtraction: true }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || "فشل الطلب");
  return d.jobId as string;
}

async function fetchStatus(jobId: string): Promise<any> {
  const r = await fetch(`${API_BASE}/translate/status/${jobId}`);
  return r.json();
}

/* ════════════════════════════════════════════════════════════════ */
export default function Home() {
  const { toast } = useToast();

  /* URL */
  const [urlInput, setUrlInput] = useState("");
  const [videoId,  setVideoId]  = useState<string | null>(null);

  /* Settings */
  const [selectedVoice,  setSelectedVoice]  = useState("ar-SA-HamedNeural");
  const [selectedEngine, setSelectedEngine] = useState<TranslationEngine>("google");
  const [voices,         setVoices]         = useState<TtsVoice[]>([]);

  /* Cookies */
  const [hasCookies,    setHasCookies]    = useState(false);
  const [showCookies,   setShowCookies]   = useState(false);
  const [cookieText,    setCookieText]    = useState("");
  const [cookiesSaving, setCookiesSaving] = useState(false);

  /* Player */
  const playerRef = useRef<YTPlayer | null>(null);
  const [ytReady,   setYtReady]   = useState(false);
  const [duration,  setDuration]  = useState(0);

  /* Persistent audio element — single element, swap src for segments */
  const audioRef = useRef<HTMLAudioElement | null>(null);

  /* Segment jobs */
  const jobsRef        = useRef<Map<number, SegJob>>(new Map());
  const [jobs, setJobs] = useState<Map<number, SegJob>>(new Map());
  const syncJobs = useCallback(() => setJobs(new Map(jobsRef.current)), []);

  /* Playback state */
  const activeSegRef      = useRef<number>(-1);
  const [activeSeg,       setActiveSeg]            = useState(-1);
  const playingSegRef     = useRef<number>(-1);
  const stopRequestedRef  = useRef(false);
  const kickCountRef      = useRef<Map<number, number>>(new Map());
  const syncLoopRef       = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastVideoTimeRef  = useRef<number>(-1);

  /* UI state */
  const [isRunning,           setIsRunning]           = useState(false);
  const [hasStarted,          setHasStarted]          = useState(false);
  const [isWaitingForProcess, setIsWaitingForProcess] = useState(false);
  const [processingProgress,  setProcessingProgress]  = useState("");
  const [syncStatus,          setSyncStatus]          = useState<"synced" | "drifted" | "seeking">("synced");
  const [currentSentence,     setCurrentSentence]     = useState<Sentence | null>(null);

  /* ── Boot ──────────────────────────────────────────────────── */
  useEffect(() => {
    fetch(`${API_BASE}/translate/models`)
      .then(r => r.json()).then(d => { if (d.voices) setVoices(d.voices); }).catch(() => {});
    fetch(`${API_BASE}/translate/cookies/status`)
      .then(r => r.json()).then(d => setHasCookies(!!d.hasCookies)).catch(() => {});

    // Create persistent audio element once
    const audio = new Audio();
    audio.preload = "auto";
    audioRef.current = audio;
    return () => {
      audio.pause();
      audio.src = "";
    };
  }, []);

  /* ── YT Player ─────────────────────────────────────────────── */
  useYouTubePlayer({
    containerId: "yt-player",
    videoId,
    onReady: (p) => {
      playerRef.current = p;
      setYtReady(true);
      const dur = p.getDuration();
      if (dur > 0) setDuration(dur);
    },
    onStateChange: (state) => {
      const audio = audioRef.current;
      if (!audio || !isRunning) return;
      if (state === YT_STATE.PAUSED) {
        if (!audio.paused) audio.pause();
      } else if (state === YT_STATE.PLAYING) {
        if (audio.src && audio.paused && !audio.ended) {
          audio.play().catch(() => {});
        }
      } else if (state === YT_STATE.ENDED) {
        audio.pause();
      }
    },
  });

  /* ── Poll a job ─────────────────────────────────────────────── */
  const pollJob = useCallback(async (seg: number, jobId: string) => {
    while (true) {
      await new Promise(r => setTimeout(r, POLL_MS));
      try {
        const s = await fetchStatus(jobId);
        const existing = jobsRef.current.get(seg);
        if (!existing) break;
        jobsRef.current.set(seg, {
          ...existing,
          status:           s.status,
          audioUrl:         s.audioUrl ?? null,
          progress:         s.progress ?? "",
          suggestedRate:    s.suggestedRate ?? null,
          audioDurationSec: s.audioDurationSec ?? null,
          sentences:        s.sentences ?? existing.sentences,
        });
        syncJobs();
        if (seg === activeSegRef.current) {
          setProcessingProgress(s.progress || "");
        }
        if (s.status === "completed" || s.status === "failed") break;
      } catch { break; }
    }
  }, [syncJobs]);

  /* ── Kick off a segment ─────────────────────────────────────── */
  const startSegJob = useCallback(async (seg: number) => {
    if (jobsRef.current.has(seg)) return; // already started
    const count = kickCountRef.current.get(seg) ?? 0;
    if (count >= 3) return;
    kickCountRef.current.set(seg, count + 1);

    jobsRef.current.set(seg, {
      jobId: "", status: "processing", audioUrl: null,
      progress: "⏳ جاري التحضير...", suggestedRate: null,
      audioDurationSec: null, sentences: [],
    });
    syncJobs();

    try {
      const jobId = await postProcess(urlInput.trim(), seg, selectedVoice, selectedEngine);
      const entry = jobsRef.current.get(seg);
      if (entry) { entry.jobId = jobId; jobsRef.current.set(seg, entry); }
      pollJob(seg, jobId);
    } catch (e: any) {
      const entry = jobsRef.current.get(seg);
      if (entry) {
        jobsRef.current.set(seg, { ...entry, status: "failed", progress: `❌ ${e.message}` });
        syncJobs();
      }
    }
  }, [urlInput, selectedVoice, selectedEngine, pollJob, syncJobs]);

  /* ── Load audio for a segment into the shared <audio> ───────── */
  const loadAudioForSeg = useCallback((seg: number, job: SegJob, videoTime: number) => {
    const audio = audioRef.current;
    if (!audio || !job.audioUrl) return;

    const offsetInSeg = Math.max(0, videoTime - seg);
    playingSegRef.current = seg;

    audio.oncanplay = () => {
      audio.oncanplay = null;
      if (playingSegRef.current !== seg) return; // superseded
      if (offsetInSeg > 0.05) {
        audio.currentTime = Math.min(offsetInSeg, (audio.duration || 999) - 0.1);
      }
      audio.play().catch(() => {});
    };
    audio.src = job.audioUrl;
    audio.load();
  }, []);

  /* ── Correct audio drift ────────────────────────────────────── */
  const correctDrift = useCallback((videoTime: number) => {
    const audio = audioRef.current;
    const seg   = playingSegRef.current;
    if (!audio || seg < 0 || !audio.src) return;
    const expectedAudioTime = videoTime - seg;
    if (expectedAudioTime < 0 || expectedAudioTime > (audio.duration || 999)) return;
    const drift = Math.abs(audio.currentTime - expectedAudioTime);
    if (drift > SYNC_THRESHOLD) {
      audio.currentTime = Math.max(0, expectedAudioTime);
      setSyncStatus("drifted");
      setTimeout(() => setSyncStatus("synced"), 500);
    }
  }, []);

  /* ── Track current sentence ─────────────────────────────────── */
  const updateSentence = useCallback((videoTime: number) => {
    const job = jobsRef.current.get(playingSegRef.current);
    if (!job?.sentences?.length) { setCurrentSentence(null); return; }
    const s = job.sentences.find(s => videoTime >= s.start && videoTime < s.end) ?? null;
    setCurrentSentence(s);
  }, []);

  /* ── Sync loop (250ms) ──────────────────────────────────────── */
  const startSyncLoop = useCallback(() => {
    if (syncLoopRef.current) clearInterval(syncLoopRef.current);
    syncLoopRef.current = setInterval(() => {
      const yt = playerRef.current;
      if (!yt) return;
      const videoTime = yt.getCurrentTime?.() ?? 0;
      const prev      = lastVideoTimeRef.current;

      updateSentence(videoTime);

      // Pre-fetch next segment
      const currentSeg = getSegStart(videoTime);
      const nextSeg    = currentSeg + BUFFER_STEP;
      if (videoTime >= currentSeg + SEGMENT_DURATION - PREFETCH_BEFORE) {
        startSegJob(nextSeg);
      }

      // Detect seek
      if (prev >= 0 && Math.abs(videoTime - prev) > SEEK_JUMP_THRESH) {
        setSyncStatus("seeking");
        const newSeg = getSegStart(videoTime);
        activeSegRef.current = newSeg;
        setActiveSeg(newSeg);

        const job = jobsRef.current.get(newSeg);
        if (job?.status === "completed" && job.audioUrl) {
          if (playingSegRef.current === newSeg) {
            const audio = audioRef.current;
            if (audio) {
              audio.currentTime = Math.max(0, videoTime - newSeg);
              audio.play().catch(() => {});
            }
          } else {
            loadAudioForSeg(newSeg, job, videoTime);
          }
        } else {
          audioRef.current?.pause();
        }
        setTimeout(() => setSyncStatus("synced"), 700);
      } else {
        // Normal drift correction
        correctDrift(videoTime);

        // Switch to next segment when we cross the boundary
        const seg = activeSegRef.current;
        if (seg >= 0 && videoTime >= seg + SEGMENT_DURATION - BUFFER_OVERLAP) {
          const nextS = seg + BUFFER_STEP;
          const nextJob = jobsRef.current.get(nextS);
          if (nextJob?.status === "completed" && nextJob.audioUrl && playingSegRef.current !== nextS) {
            activeSegRef.current = nextS;
            setActiveSeg(nextS);
            setProcessingProgress("");
            loadAudioForSeg(nextS, nextJob, videoTime);
          }
        }
      }

      lastVideoTimeRef.current = videoTime;
    }, 250);
  }, [correctDrift, loadAudioForSeg, startSegJob, updateSentence]);

  const stopSyncLoop = useCallback(() => {
    if (syncLoopRef.current) { clearInterval(syncLoopRef.current); syncLoopRef.current = null; }
  }, []);

  /* ── Wait for first segment then auto-play ──────────────────── */
  const waitAndPlayFirst = useCallback(async (seg: number) => {
    setIsWaitingForProcess(true);
    while (!stopRequestedRef.current) {
      await new Promise(r => setTimeout(r, 400));
      const job = jobsRef.current.get(seg);
      if (!job) continue;
      setProcessingProgress(job.progress);
      if (job.status === "completed" && job.audioUrl) break;
      if (job.status === "failed") {
        setIsWaitingForProcess(false);
        setIsRunning(false);
        toast({ title: "فشلت المعالجة", description: job.progress, variant: "destructive" });
        return;
      }
    }
    if (stopRequestedRef.current) { setIsWaitingForProcess(false); return; }

    const job = jobsRef.current.get(seg);
    if (!job?.audioUrl) { setIsWaitingForProcess(false); return; }

    // All ready — start playing
    setIsWaitingForProcess(false);
    activeSegRef.current = seg;
    setActiveSeg(seg);
    lastVideoTimeRef.current = -1;

    const startVt = playerRef.current?.getCurrentTime() ?? 0;
    loadAudioForSeg(seg, job, startVt);

    playerRef.current?.setVolume?.(0);
    playerRef.current?.playVideo?.();

    startSyncLoop();
  }, [loadAudioForSeg, startSyncLoop, toast]);

  /* ── Start translation ──────────────────────────────────────── */
  const handleStart = useCallback(async () => {
    if (!videoId || !ytReady || !selectedVoice) return;

    // Reset
    stopRequestedRef.current = false;
    jobsRef.current.clear();
    kickCountRef.current.clear();
    lastVideoTimeRef.current = -1;
    playingSegRef.current = -1;
    audioRef.current?.pause();
    if (audioRef.current) { audioRef.current.src = ""; }
    syncJobs();
    stopSyncLoop();

    setIsRunning(true);
    setHasStarted(true);
    setSyncStatus("synced");
    setCurrentSentence(null);
    setProcessingProgress("");

    const videoTime = playerRef.current?.getCurrentTime() ?? 0;
    const seg = getSegStart(videoTime);

    playerRef.current?.pauseVideo?.();

    await startSegJob(seg);
    await waitAndPlayFirst(seg);
  }, [videoId, ytReady, selectedVoice, startSegJob, waitAndPlayFirst, stopSyncLoop, syncJobs]);

  /* ── Stop translation ───────────────────────────────────────── */
  const handleStop = useCallback(() => {
    stopRequestedRef.current = true;
    stopSyncLoop();
    audioRef.current?.pause();
    playerRef.current?.setVolume?.(100);
    setIsRunning(false);
    setIsWaitingForProcess(false);
    setCurrentSentence(null);
    setSyncStatus("synced");
  }, [stopSyncLoop]);

  /* ── Load video ─────────────────────────────────────────────── */
  function handleLoadVideo() {
    const vid = extractVideoId(urlInput.trim());
    if (!vid) {
      toast({ title: "رابط غير صحيح", description: "أدخل رابط يوتيوب صحيح", variant: "destructive" });
      return;
    }
    if (isRunning) handleStop();
    setVideoId(vid);
    setHasStarted(false);
    setActiveSeg(-1);
    activeSegRef.current = -1;
    jobsRef.current.clear();
    kickCountRef.current.clear();
    syncJobs();
    setYtReady(false);
    setDuration(0);
  }

  /* ── Cookies ────────────────────────────────────────────────── */
  async function handleSaveCookies() {
    if (!cookieText.trim()) return;
    setCookiesSaving(true);
    try {
      const r = await fetch(`${API_BASE}/translate/cookies`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookies: cookieText.trim() }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      setHasCookies(true); setCookieText(""); setShowCookies(false);
      toast({ title: d.message ?? "تم حفظ الكوكيز ✅" });
    } catch (err: any) {
      toast({ title: "فشل الحفظ", description: err.message, variant: "destructive" });
    } finally { setCookiesSaving(false); }
  }

  async function handleDeleteCookies() {
    await fetch(`${API_BASE}/translate/cookies`, { method: "DELETE" });
    setHasCookies(false);
    toast({ title: "تم الحذف" });
  }

  /* ── Derived ────────────────────────────────────────────────── */
  const activeJob     = activeSeg >= 0 ? jobs.get(activeSeg) : undefined;
  const isValid       = !!videoId;
  const sortedSegKeys = [...jobs.keys()].sort((a, b) => a - b);

  /* ════════════════════════════════════════════════════════════ */
  return (
    <div dir="rtl" className="min-h-dvh bg-slate-950 text-white flex flex-col">

      {/* ── Header ──────────────────────────────────────────── */}
      <header className="sticky top-0 z-40 bg-slate-950/95 backdrop-blur border-b border-slate-800 px-4 py-2.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="text-lg">🎬</span>
          <span className="font-bold text-sm bg-gradient-to-l from-violet-400 to-indigo-400 bg-clip-text text-transparent tracking-tight">
            مترجم الفيديو
          </span>
        </div>
        <div className="flex items-center gap-2">
          <AnimatePresence>
            {isRunning && syncStatus !== "synced" && (
              <motion.span
                initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                  syncStatus === "seeking"
                    ? "bg-amber-500/90 text-white"
                    : "bg-blue-500/90 text-white"
                }`}
              >
                {syncStatus === "seeking" ? "⏩ تزامن..." : "🔄 ضبط..."}
              </motion.span>
            )}
          </AnimatePresence>
          {isRunning && syncStatus === "synced" && activeJob?.status === "completed" && (
            <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
              🔊 متزامن
            </span>
          )}
          <button
            onClick={() => setShowCookies(v => !v)}
            className={`flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg border transition-colors ${
              hasCookies
                ? "border-emerald-700/50 text-emerald-400 bg-emerald-900/20"
                : "border-slate-700 text-slate-500 hover:text-slate-300"
            }`}
          >
            <Cookie className="w-3 h-3" />
            {hasCookies ? "✓ كوكيز" : "كوكيز"}
          </button>
        </div>
      </header>

      <main className="flex-1 flex flex-col w-full max-w-lg mx-auto px-4 pt-4 pb-8 gap-4">

        {/* ── URL Input ───────────────────────────────────────── */}
        <div className="flex gap-2">
          <Input
            value={urlInput}
            onChange={e => setUrlInput(e.target.value)}
            onKeyDown={e => e.key === "Enter" && handleLoadVideo()}
            placeholder="الصق رابط يوتيوب هنا..."
            className="flex-1 h-11 bg-slate-900 border-slate-700 text-white placeholder:text-slate-600 text-sm rounded-xl"
            dir="ltr"
          />
          <Button
            onClick={handleLoadVideo}
            disabled={!urlInput.trim()}
            className="h-11 px-4 shrink-0 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sm font-medium"
          >
            تحميل
          </Button>
        </div>

        {/* ── Empty state ─────────────────────────────────────── */}
        {!isValid && (
          <div className="flex flex-col items-center justify-center py-20 text-slate-700 gap-3">
            <span className="text-5xl">📹</span>
            <p className="text-sm">الصق رابط يوتيوب واضغط تحميل</p>
          </div>
        )}

        {/* ── Video area ──────────────────────────────────────── */}
        {isValid && (
          <>
            {/* Video container: 16:9, no fullscreen */}
            <div className="relative w-full rounded-2xl overflow-hidden bg-black border border-slate-800 shadow-2xl"
                 style={{ aspectRatio: "16/9" }}>
              <div id="yt-player" className="absolute inset-0 w-full h-full" />

              {/* ── Waiting / processing overlay ─────────────── */}
              <AnimatePresence>
                {isWaitingForProcess && (
                  <motion.div
                    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                    className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-black/85 backdrop-blur-sm px-6"
                  >
                    <div className="relative mb-4">
                      <div className="absolute inset-0 rounded-full bg-violet-500/20 blur-xl" />
                      <div className="w-14 h-14 rounded-full border-4 border-violet-500/30 border-t-violet-500 animate-spin" />
                      <Volume2 className="w-5 h-5 text-violet-400 absolute inset-0 m-auto" />
                    </div>
                    <p className="text-white font-semibold text-base mb-1">جاري معالجة الفيديو</p>
                    <AnimatePresence mode="wait">
                      <motion.p
                        key={processingProgress}
                        initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                        className="text-slate-300 text-sm text-center mb-1"
                      >
                        {processingProgress || "يتم تحضير الترجمة العربية..."}
                      </motion.p>
                    </AnimatePresence>
                    <p className="text-slate-500 text-xs text-center">سيبدأ الفيديو تلقائياً بعد الانتهاء</p>
                    <div className="flex gap-1.5 mt-4">
                      {[0, 1, 2].map(i => (
                        <motion.div key={i}
                          className="w-2 h-2 rounded-full bg-violet-500"
                          animate={{ scale: [1, 1.5, 1], opacity: [0.5, 1, 0.5] }}
                          transition={{ duration: 1.2, repeat: Infinity, delay: i * 0.2 }}
                        />
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* ── Current sentence ────────────────────────────── */}
            <AnimatePresence>
              {isRunning && !isWaitingForProcess && (
                <motion.div
                  initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                  className="bg-slate-900 border border-slate-800 rounded-2xl px-4 py-3 min-h-[60px] flex flex-col justify-center"
                >
                  <AnimatePresence mode="wait">
                    {currentSentence ? (
                      <motion.div
                        key={currentSentence.start}
                        initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                        transition={{ duration: 0.15 }}
                      >
                        <p className="text-base font-semibold text-white leading-snug">{currentSentence.arabic}</p>
                        <p className="text-xs text-slate-500 mt-0.5" dir="ltr">{currentSentence.text}</p>
                      </motion.div>
                    ) : (
                      <p className="text-slate-600 text-sm">سيظهر النص هنا أثناء التشغيل...</p>
                    )}
                  </AnimatePresence>
                </motion.div>
              )}
            </AnimatePresence>

            {/* ── Settings card ────────────────────────────────── */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col gap-3">
              <div className="flex flex-col sm:flex-row gap-2.5">
                <div className="flex-1">
                  <Label className="text-[11px] text-slate-500 mb-1.5 block">الصوت</Label>
                  <Select value={selectedVoice} onValueChange={setSelectedVoice} disabled={isRunning}>
                    <SelectTrigger className="bg-slate-800 border-slate-700 text-slate-200 text-xs h-9 rounded-lg w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-slate-900 border-slate-700 max-h-56">
                      {(voices.length > 0 ? voices : [
                        { id: "ar-SA-HamedNeural",   name: "🇸🇦 حامد - السعودية", lang: "ar" },
                        { id: "ar-SA-ZariyahNeural", name: "🇸🇦 ذرية - السعودية", lang: "ar" },
                        { id: "ar-EG-ShakirNeural",  name: "🇪🇬 شاكر - مصر",      lang: "ar" },
                        { id: "ar-EG-SalmaNeural",   name: "🇪🇬 سلمى - مصر",      lang: "ar" },
                        { id: "ar-IQ-BasselNeural",  name: "🇮🇶 باسل - العراق",    lang: "ar" },
                        { id: "ar-IQ-RanaNeural",    name: "🇮🇶 رنا - العراق",     lang: "ar" },
                        { id: "ar-KW-FahedNeural",   name: "🇰🇼 فهد - الكويت",    lang: "ar" },
                        { id: "ar-KW-NouraNeural",   name: "🇰🇼 نورا - الكويت",   lang: "ar" },
                      ]).map(v => (
                        <SelectItem key={v.id} value={v.id} className="text-slate-200 text-xs">{v.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex-1">
                  <Label className="text-[11px] text-slate-500 mb-1.5 block">محرك الترجمة</Label>
                  <Select value={selectedEngine} onValueChange={v => setSelectedEngine(v as TranslationEngine)} disabled={isRunning}>
                    <SelectTrigger className="bg-slate-800 border-slate-700 text-slate-200 text-xs h-9 rounded-lg w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-slate-900 border-slate-700">
                      <SelectItem value="google"       className="text-xs">🌍 Google Translate — مجاني</SelectItem>
                      <SelectItem value="pollinations" className="text-xs">🤖 Pollinations AI — مجاني</SelectItem>
                      <SelectItem value="openai"       className="text-xs">✨ OpenAI GPT</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {/* Start / Stop button */}
              {!isRunning ? (
                <Button
                  onClick={handleStart}
                  disabled={!ytReady || !selectedVoice}
                  className="w-full h-11 rounded-xl font-bold text-sm gap-2 bg-violet-600 hover:bg-violet-500"
                >
                  <Play className="w-4 h-4" />
                  {ytReady ? "شغّل مع الترجمة العربية" : "جاري تحميل المشغّل..."}
                </Button>
              ) : (
                <Button
                  onClick={handleStop}
                  variant="destructive"
                  className="w-full h-11 rounded-xl font-bold text-sm gap-2"
                >
                  <Square className="w-4 h-4" />
                  إيقاف الترجمة
                </Button>
              )}

              {/* Buffer progress */}
              <AnimatePresence>
                {hasStarted && sortedSegKeys.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
                    className="flex flex-col gap-1.5 pt-2 border-t border-slate-800"
                  >
                    <p className="text-[11px] text-slate-500 font-medium flex items-center gap-1.5">
                      <Layers className="w-3 h-3" /> حالة Buffers
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {sortedSegKeys.map((seg, idx) => {
                        const job = jobs.get(seg)!;
                        const bufLabel = ["A", "B", "C"][idx] ?? `${idx + 1}`;
                        const isActive = activeSeg === seg;
                        return (
                          <div key={seg} className={`flex items-center gap-1 px-2 py-1 rounded-lg text-xs border transition-all ${
                            isActive
                              ? "bg-violet-500/20 border-violet-500/40 text-violet-300"
                              : job.status === "completed"
                              ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400"
                              : job.status === "failed"
                              ? "bg-red-500/10 border-red-500/20 text-red-400"
                              : "bg-slate-800 border-slate-700 text-slate-400"
                          }`}>
                            {job.status === "completed"
                              ? <CheckCircle2 className="w-3 h-3" />
                              : job.status === "processing"
                              ? <Loader2 className="w-3 h-3 animate-spin" />
                              : null}
                            <span className="font-bold text-[10px] opacity-60">Buf {bufLabel}</span>
                            <span>{segLabel(seg)}</span>
                          </div>
                        );
                      })}
                    </div>

                    {/* Progress bar for active segment processing */}
                    <AnimatePresence>
                      {isWaitingForProcess && processingProgress && (
                        <motion.div
                          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                          className="mt-1"
                        >
                          <div className="h-1 bg-slate-800 rounded-full overflow-hidden">
                            <motion.div
                              className="h-full bg-gradient-to-l from-violet-500 to-indigo-500 rounded-full"
                              animate={{ width: processingProgress.includes("✅") ? "100%" : "60%" }}
                              transition={{ duration: 0.5 }}
                            />
                          </div>
                          <p className="text-[11px] text-slate-500 mt-1 truncate">{processingProgress}</p>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* ── Sentences list ────────────────────────────────── */}
            <AnimatePresence>
              {isRunning && (activeJob?.sentences?.length ?? 0) > 0 && (
                <motion.div
                  initial={{ opacity: 0 }} animate={{ opacity: 1 }}
                  className="bg-slate-900 border border-slate-800 rounded-2xl p-3"
                >
                  <p className="text-[11px] text-slate-500 font-medium mb-2 px-1">
                    الجمل المترجمة ({activeJob?.sentences?.length ?? 0})
                  </p>
                  <div className="flex flex-col gap-1 max-h-48 overflow-y-auto">
                    {(activeJob?.sentences ?? []).map((s, idx) => {
                      const active = currentSentence?.start === s.start;
                      return (
                        <motion.div
                          key={`${s.start}-${idx}`}
                          initial={{ opacity: 0 }} animate={{ opacity: 1 }}
                          transition={{ delay: idx * 0.02 }}
                          onClick={() => {
                            playerRef.current?.seekTo(s.start, true);
                            const audio = audioRef.current;
                            if (audio && playingSegRef.current >= 0) {
                              audio.currentTime = Math.max(0, s.start - playingSegRef.current);
                            }
                          }}
                          className={`px-3 py-2 rounded-xl cursor-pointer transition-all ${
                            active
                              ? "bg-violet-600/20 border border-violet-500/40"
                              : "hover:bg-slate-800 border border-transparent"
                          }`}
                        >
                          <p className={`text-sm leading-snug ${active ? "text-violet-200" : "text-slate-300"}`}>
                            {s.arabic}
                          </p>
                          <p className="text-[10px] text-slate-600 mt-0.5" dir="ltr">
                            {s.start.toFixed(1)}s — {s.text.slice(0, 50)}
                          </p>
                        </motion.div>
                      );
                    })}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </>
        )}

        {/* ── Cookies panel ─────────────────────────────────── */}
        <AnimatePresence>
          {showCookies && (
            <motion.div
              initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 6 }}
              className="bg-slate-900 border border-slate-800 rounded-2xl p-4"
            >
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-medium text-slate-200 flex items-center gap-2">
                  <Cookie className="w-4 h-4" /> كوكيز يوتيوب
                </h3>
                <button onClick={() => setShowCookies(false)} className="text-slate-500 hover:text-slate-300 text-xl leading-none">×</button>
              </div>
              <p className="text-xs text-slate-600 mb-3 leading-relaxed">
                إذا طلب يوتيوب تسجيل الدخول، استخدم إضافة "Get cookies.txt LOCALLY" والصق المحتوى هنا (Netscape format).
              </p>
              {hasCookies ? (
                <div className="flex items-center justify-between bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-3 py-2.5">
                  <span className="text-xs text-emerald-400">✅ كوكيز محفوظة وجاهزة</span>
                  <Button size="sm" variant="ghost"
                    onClick={handleDeleteCookies}
                    className="text-red-400 hover:text-red-300 hover:bg-red-500/10 h-7 gap-1 text-xs"
                  >
                    <Trash2 className="w-3 h-3" /> حذف
                  </Button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <textarea
                    value={cookieText} onChange={e => setCookieText(e.target.value)}
                    placeholder="# Netscape HTTP Cookie File&#10;.youtube.com  TRUE  /  ..."
                    className="w-full h-24 bg-slate-800 border border-slate-700 rounded-lg p-2.5 text-xs font-mono text-slate-300 placeholder:text-slate-600 resize-none focus:outline-none focus:border-slate-600"
                    dir="ltr"
                  />
                  <Button
                    onClick={handleSaveCookies}
                    disabled={cookiesSaving || !cookieText.trim()}
                    className="bg-violet-600 hover:bg-violet-500 text-white text-xs h-9"
                  >
                    {cookiesSaving && <Loader2 className="w-3 h-3 animate-spin ml-1" />}
                    حفظ الكوكيز
                  </Button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      <footer className="py-2 text-center text-[10px] text-slate-800">
        Whisper · Edge TTS · yt-dlp · ffmpeg
      </footer>
    </div>
  );
}
