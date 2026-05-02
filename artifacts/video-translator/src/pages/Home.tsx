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
import { useYouTubePlayer, YT_STATE, type YTPlayer } from "@/hooks/use-youtube-player";

const API_BASE = "/api";
const SEG = 60; // segment duration seconds
const PREFETCH_BEFORE = 15; // start next segment X seconds before end

/* ── Types ───────────────────────────────────────────────── */
interface Sentence { start: number; end: number; text: string; arabic: string; }

interface JobStatus {
  jobId: string;
  status: "pending" | "processing" | "completed" | "failed";
  progress: string;
  audioUrl: string | null;
  error: string | null;
  startTime: number | null;
  audioDurationSec: number | null;
  sentences: Sentence[] | null;
}

interface SegmentState {
  jobId: string;
  segStart: number;
  status: "pending" | "processing" | "completed" | "failed";
  progress: string;
  progressPct: number;
  audioUrl: string | null;
  sentences: Sentence[];
  audio: HTMLAudioElement | null;
  audioReady: boolean;
  error: string | null;
}

interface TtsVoice { id: string; name: string; lang: string; }

/* ── Helpers ─────────────────────────────────────────────── */
function extractVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") return u.pathname.slice(1).split("?")[0];
    if (u.searchParams.has("v")) return u.searchParams.get("v");
  } catch {}
  return null;
}

function calcPct(progress: string, status: string): number {
  if (status === "completed") return 100;
  if (status === "failed") return 0;
  if (progress.includes("تنزيل")) return 10;
  if (progress.includes("Whisper") || progress.includes("نموذج")) return 25;
  const m = progress.match(/(\d+)\/(\d+)/);
  if (m) return 25 + Math.round((+m[1] / +m[2]) * 60);
  if (progress.includes("تجميع")) return 90;
  return 5;
}

/* ════════════════════════════════════════════════════════════ */
export default function Home() {
  const { toast } = useToast();

  /* URL / Video */
  const [urlInput, setUrlInput] = useState("");
  const [videoId, setVideoId] = useState<string | null>(null);

  /* Settings */
  const [selectedVoice, setSelectedVoice] = useState("ar-SA-HamedNeural");
  const [translationEngine, setTranslationEngine] = useState("google");
  const [voices, setVoices] = useState<TtsVoice[]>([]);

  /* Cookies */
  const [hasCookies, setHasCookies] = useState(false);
  const [cookiesText, setCookiesText] = useState("");
  const [showCookiesPanel, setShowCookiesPanel] = useState(false);

  /* Player */
  const playerRef = useRef<YTPlayer | null>(null);
  const videoTimeRef = useRef(0);

  /* Segments map: segStart → SegmentState */
  const segmentsRef = useRef<Map<number, SegmentState>>(new Map());
  const [segments, setSegments] = useState<Map<number, SegmentState>>(new Map());

  /* Active playback */
  const [activeSegStart, setActiveSegStart] = useState<number | null>(null);
  const activeSegStartRef = useRef<number | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [readyToPlay, setReadyToPlay] = useState(false); // first segment done, waiting user tap
  const readyJobRef = useRef<{ audioUrl: string; segStart: number } | null>(null);

  /* Current sentence */
  const [currentSentence, setCurrentSentence] = useState<Sentence | null>(null);
  const allSentencesRef = useRef<Sentence[]>([]);

  /* Sync */
  const syncRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isCorrectingRef = useRef(false);
  const [syncBadge, setSyncBadge] = useState<"ok" | "fix" | "seek">("ok");

  /* Polling */
  const pollersRef = useRef<Map<string, ReturnType<typeof setInterval>>>(new Map());

  /* ── Boot ─────────────────────────────────────────────── */
  useEffect(() => {
    fetch(`${API_BASE}/translate/models`)
      .then(r => r.json()).then(d => { if (d.voices) setVoices(d.voices); }).catch(() => {});
    fetch(`${API_BASE}/translate/cookies/status`)
      .then(r => r.json()).then(d => setHasCookies(!!d.hasCookies)).catch(() => {});
  }, []);

  /* ── YT Player ────────────────────────────────────────── */
  useYouTubePlayer({
    containerId: "yt-player",
    videoId,
    onReady: (p) => { playerRef.current = p; },
    onStateChange: (state) => {
      if (state === YT_STATE.PAUSED) {
        getActiveAudio()?.pause();
        clearSync();
      } else if (state === YT_STATE.PLAYING && isPlaying) {
        getActiveAudio()?.play().catch(() => {});
        startSync();
      }
    },
    onError: (code) => {
      toast({ title: "خطأ في الفيديو", description: `كود: ${code}`, variant: "destructive" });
    },
  });

  /* ── Sentence tracker ─────────────────────────────────── */
  useEffect(() => {
    const t = setInterval(() => {
      const vt = playerRef.current?.getCurrentTime() ?? 0;
      videoTimeRef.current = vt;

      // Update current sentence
      const found = allSentencesRef.current.find(s => vt >= s.start && vt < s.end) ?? null;
      setCurrentSentence(found);

      // Prefetch next segment
      if (isPlaying && activeSegStartRef.current !== null) {
        const segEnd = activeSegStartRef.current + SEG;
        if (vt >= segEnd - PREFETCH_BEFORE) {
          const nextStart = segEnd;
          if (!segmentsRef.current.has(nextStart)) {
            requestSegment(nextStart);
          }
        }
        // Hand off audio when we cross the boundary
        if (vt >= segEnd) {
          const nextStart = segEnd;
          const next = segmentsRef.current.get(nextStart);
          if (next?.audioReady && next.audio) {
            switchToSegment(nextStart);
          }
        }
      }
    }, 300);
    return () => clearInterval(t);
  }, [isPlaying]);

  /* ── Sync helpers ─────────────────────────────────────── */
  function getActiveAudio(): HTMLAudioElement | null {
    if (activeSegStartRef.current === null) return null;
    return segmentsRef.current.get(activeSegStartRef.current)?.audio ?? null;
  }

  function clearSync() {
    if (syncRef.current) { clearInterval(syncRef.current); syncRef.current = null; }
  }

  function startSync() {
    clearSync();
    syncRef.current = setInterval(() => {
      const audio = getActiveAudio();
      const player = playerRef.current;
      if (!audio || !player) return;
      if (player.getPlayerState() !== YT_STATE.PLAYING) return;
      const seg = activeSegStartRef.current ?? 0;
      const expected = videoTimeRef.current - seg;
      if (expected < 0 || expected > audio.duration + 1) return;
      const drift = Math.abs(audio.currentTime - expected);
      if (drift > 0.8 && !isCorrectingRef.current) {
        isCorrectingRef.current = true;
        audio.currentTime = Math.max(0, expected);
        setSyncBadge("fix");
        setTimeout(() => { isCorrectingRef.current = false; setSyncBadge("ok"); }, 1500);
      }
    }, 250);
  }

  /* ── Switch to next segment ───────────────────────────── */
  function switchToSegment(segStart: number) {
    const prev = activeSegStartRef.current;
    if (prev !== null && prev !== segStart) {
      const prevSeg = segmentsRef.current.get(prev);
      prevSeg?.audio?.pause();
    }

    const seg = segmentsRef.current.get(segStart);
    if (!seg?.audio) return;

    activeSegStartRef.current = segStart;
    setActiveSegStart(segStart);

    const audio = seg.audio;
    const vt = videoTimeRef.current;
    audio.currentTime = Math.max(0, vt - segStart);
    if (playerRef.current?.getPlayerState() === YT_STATE.PLAYING) {
      audio.play().catch(() => {});
    }

    // Merge sentences
    allSentencesRef.current = [
      ...allSentencesRef.current.filter(s => s.start < segStart),
      ...seg.sentences,
    ];
    setSegments(new Map(segmentsRef.current));
  }

  /* ── Request a segment ────────────────────────────────── */
  const requestSegment = useCallback(async (segStart: number) => {
    if (segmentsRef.current.has(segStart)) return;

    // Create placeholder
    const placeholder: SegmentState = {
      jobId: "",
      segStart,
      status: "pending",
      progress: "في الانتظار...",
      progressPct: 0,
      audioUrl: null,
      sentences: [],
      audio: null,
      audioReady: false,
      error: null,
    };
    segmentsRef.current.set(segStart, placeholder);
    setSegments(new Map(segmentsRef.current));

    try {
      const res = await fetch(`${API_BASE}/translate/process`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoUrl: urlInput.trim(),
          startTime: segStart,
          voice: selectedVoice,
          translationEngine,
          forceAudioExtraction: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message ?? "خطأ");

      const jobId = data.jobId as string;
      segmentsRef.current.set(segStart, { ...placeholder, jobId, status: "processing" });
      setSegments(new Map(segmentsRef.current));

      pollSegment(jobId, segStart);
    } catch (err: any) {
      segmentsRef.current.set(segStart, { ...placeholder, status: "failed", error: err.message });
      setSegments(new Map(segmentsRef.current));
    }
  }, [urlInput, selectedVoice, translationEngine]);

  /* ── Poll a segment ───────────────────────────────────── */
  function pollSegment(jobId: string, segStart: number) {
    if (pollersRef.current.has(jobId)) return;

    const poller = setInterval(async () => {
      try {
        const res = await fetch(`${API_BASE}/translate/status/${jobId}`);
        if (!res.ok) return;
        const data: JobStatus = await res.json();

        const prev = segmentsRef.current.get(segStart);
        if (!prev) return;

        const pct = calcPct(data.progress, data.status);
        const updated: SegmentState = {
          ...prev,
          status: data.status,
          progress: data.progress,
          progressPct: pct,
          audioUrl: data.audioUrl,
          sentences: data.sentences ?? prev.sentences,
          error: data.error,
        };
        segmentsRef.current.set(segStart, updated);
        setSegments(new Map(segmentsRef.current));

        if (data.status === "completed" && data.audioUrl) {
          clearInterval(poller);
          pollersRef.current.delete(jobId);
          loadAudio(data.audioUrl, segStart);
        } else if (data.status === "failed") {
          clearInterval(poller);
          pollersRef.current.delete(jobId);
          if (segStart === 0) {
            toast({ title: "فشلت المعالجة", description: data.error ?? "خطأ", variant: "destructive" });
          }
        }
      } catch {}
    }, 1500);
    pollersRef.current.set(jobId, poller);
  }

  /* ── Load audio for segment ───────────────────────────── */
  function loadAudio(audioUrl: string, segStart: number) {
    const audio = new Audio(audioUrl);
    audio.preload = "auto";

    audio.addEventListener("canplaythrough", () => {
      const seg = segmentsRef.current.get(segStart);
      if (!seg) return;

      const updatedSeg: SegmentState = { ...seg, audio, audioReady: true };
      segmentsRef.current.set(segStart, updatedSeg);
      setSegments(new Map(segmentsRef.current));

      // Merge sentences into allSentences
      allSentencesRef.current = mergeSegSentences(allSentencesRef.current, updatedSeg.sentences);

      if (segStart === 0 && !isPlaying) {
        // First segment done → show play overlay
        readyJobRef.current = { audioUrl, segStart };
        setReadyToPlay(true);
      } else if (segStart > 0 && isPlaying) {
        // Future segment → if video already past boundary, switch now
        if (videoTimeRef.current >= segStart) {
          switchToSegment(segStart);
        }
        // Otherwise the time-watcher will handle it
      }
    }, { once: true });

    audio.addEventListener("error", () => {
      const seg = segmentsRef.current.get(segStart);
      if (seg) {
        segmentsRef.current.set(segStart, { ...seg, status: "failed", error: "خطأ في تحميل الصوت" });
        setSegments(new Map(segmentsRef.current));
      }
    });
  }

  function mergeSegSentences(all: Sentence[], newOnes: Sentence[]): Sentence[] {
    if (!newOnes.length) return all;
    const minStart = newOnes[0].start;
    return [...all.filter(s => s.start < minStart), ...newOnes];
  }

  /* ── Tap-to-play (user gesture) ───────────────────────── */
  function handleTapPlay() {
    const job = readyJobRef.current;
    if (!job) return;

    setReadyToPlay(false);
    setIsPlaying(true);
    activeSegStartRef.current = job.segStart;
    setActiveSegStart(job.segStart);

    const seg = segmentsRef.current.get(job.segStart);
    if (!seg?.audio) return;

    const audio = seg.audio;
    const vt = playerRef.current?.getCurrentTime() ?? 0;
    audio.currentTime = Math.max(0, vt - job.segStart);

    // Mute YouTube, play Arabic audio
    playerRef.current?.setVolume?.(0);
    playerRef.current?.playVideo?.();
    audio.play().then(() => {
      startSync();
    }).catch(() => {
      toast({ title: "⚠️ الصوت محجوب", description: "اضغط مرة أخرى لتشغيل الصوت", variant: "destructive" });
    });
  }

  /* ── Load video ───────────────────────────────────────── */
  function handleLoadVideo() {
    const vid = extractVideoId(urlInput.trim());
    if (!vid) {
      toast({ title: "رابط غير صحيح", description: "أدخل رابط يوتيوب صحيح", variant: "destructive" });
      return;
    }
    resetAll();
    setVideoId(vid);
  }

  /* ── Start translation ────────────────────────────────── */
  function handleStartTranslation() {
    if (!videoId) { toast({ title: "حمّل الفيديو أولاً", variant: "destructive" }); return; }
    resetAll();
    playerRef.current?.pauseVideo?.();
    const startTime = Math.floor((playerRef.current?.getCurrentTime() ?? 0) / SEG) * SEG;
    requestSegment(startTime);
  }

  /* ── Reset all ────────────────────────────────────────── */
  function resetAll() {
    pollersRef.current.forEach(p => clearInterval(p));
    pollersRef.current.clear();
    segmentsRef.current.forEach(seg => seg.audio?.pause());
    segmentsRef.current.clear();
    setSegments(new Map());
    activeSegStartRef.current = null;
    setActiveSegStart(null);
    setIsPlaying(false);
    setReadyToPlay(false);
    setCurrentSentence(null);
    allSentencesRef.current = [];
    readyJobRef.current = null;
    clearSync();
    setSyncBadge("ok");
  }

  /* ── Cleanup ──────────────────────────────────────────── */
  useEffect(() => () => { resetAll(); }, []);

  /* ── Cookies ──────────────────────────────────────────── */
  async function handleSaveCookies() {
    if (!cookiesText.trim()) return;
    try {
      const res = await fetch(`${API_BASE}/translate/cookies`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookies: cookiesText.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setHasCookies(true); setCookiesText(""); setShowCookiesPanel(false);
      toast({ title: data.message ?? "تم حفظ الكوكيز ✅" });
    } catch (err: any) {
      toast({ title: "فشل الحفظ", description: err.message, variant: "destructive" });
    }
  }
  async function handleDeleteCookies() {
    await fetch(`${API_BASE}/translate/cookies`, { method: "DELETE" });
    setHasCookies(false); toast({ title: "تم الحذف" });
  }

  /* ── Derived UI state ─────────────────────────────────── */
  const seg0 = segments.get(0) ?? null;
  const isFirstProcessing = !!seg0 && seg0.status !== "completed" && seg0.status !== "failed" && !isPlaying && !readyToPlay;
  const allSegs = [...segments.values()].sort((a, b) => a.segStart - b.segStart);
  const progressingSegs = allSegs.filter(s => s.status === "processing" && s.segStart > 0);
  const allSentences = allSentencesRef.current;

  /* ════════════════════════════════════════════════════════ */
  return (
    <div dir="rtl" className="min-h-dvh bg-zinc-950 text-white flex flex-col">

      {/* ── Header ────────────────────────────────────── */}
      <header className="sticky top-0 z-50 bg-zinc-950/95 backdrop-blur border-b border-zinc-800 px-3 py-2 flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <span className="text-base">🎬</span>
          <span className="font-bold text-sm bg-gradient-to-l from-blue-400 to-purple-400 bg-clip-text text-transparent">
            مترجم الفيديو
          </span>
        </div>
        <div className="flex items-center gap-2">
          {/* Sync badge */}
          <AnimatePresence>
            {isPlaying && syncBadge !== "ok" && (
              <motion.span
                initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}
                className="text-xs px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30"
              >⚡ ضبط</motion.span>
            )}
          </AnimatePresence>
          {/* Progressive segments indicator */}
          <AnimatePresence>
            {progressingSegs.length > 0 && (
              <motion.span
                initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                className="text-xs px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/30 flex items-center gap-1"
              >
                <motion.span animate={{ opacity: [1, 0.3, 1] }} transition={{ repeat: Infinity, duration: 1 }} className="inline-block w-1.5 h-1.5 rounded-full bg-blue-400" />
                جزء {Math.floor(progressingSegs[0].segStart / SEG) + 1} ← {progressingSegs[0].progressPct}%
              </motion.span>
            )}
          </AnimatePresence>
          <button
            onClick={() => setShowCookiesPanel(v => !v)}
            className={`text-xs px-2 py-1 rounded border ${hasCookies ? "border-green-700/50 text-green-400" : "border-zinc-700 text-zinc-500 hover:text-zinc-300"}`}
          >
            🍪 {hasCookies ? "✓" : "كوكيز"}
          </button>
        </div>
      </header>

      <main className="flex-1 flex flex-col w-full max-w-lg mx-auto px-3 pt-3 pb-6 gap-3">

        {/* ── URL bar ───────────────────────────────── */}
        <div className="flex gap-2">
          <Input
            value={urlInput}
            onChange={e => setUrlInput(e.target.value)}
            onKeyDown={e => e.key === "Enter" && handleLoadVideo()}
            placeholder="الصق رابط يوتيوب..."
            className="flex-1 h-11 bg-zinc-900 border-zinc-700 text-white placeholder:text-zinc-600 text-sm rounded-xl"
            dir="ltr"
          />
          <Button
            onClick={handleLoadVideo}
            disabled={!urlInput.trim()}
            className="h-11 px-4 shrink-0 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 font-medium text-sm"
          >
            تحميل
          </Button>
        </div>

        {/* ── No video state ─────────────────────────── */}
        {!videoId && (
          <div className="flex flex-col items-center justify-center py-24 text-zinc-700 gap-3">
            <span className="text-5xl">📹</span>
            <p className="text-sm">الصق رابط يوتيوب واضغط تحميل</p>
          </div>
        )}

        {/* ── Video loaded ───────────────────────────── */}
        {videoId && (
          <div className="flex flex-col gap-3">

            {/* Video player */}
            <div className="relative w-full rounded-2xl overflow-hidden bg-black border border-zinc-800/80 shadow-2xl" style={{ aspectRatio: "16/9" }}>
              <div id="yt-player" className="absolute inset-0 w-full h-full" />

              {/* ── Processing overlay (first segment) ── */}
              <AnimatePresence>
                {isFirstProcessing && (
                  <motion.div
                    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                    className="absolute inset-0 z-10 bg-black/80 backdrop-blur-sm flex flex-col items-center justify-center gap-4 px-6"
                  >
                    {/* Spinner ring */}
                    <div className="relative w-16 h-16">
                      <div className="absolute inset-0 rounded-full border-4 border-zinc-700" />
                      <motion.div
                        className="absolute inset-0 rounded-full border-4 border-t-blue-400 border-r-transparent border-b-transparent border-l-transparent"
                        animate={{ rotate: 360 }}
                        transition={{ repeat: Infinity, duration: 1, ease: "linear" }}
                      />
                      <div className="absolute inset-0 flex items-center justify-center">
                        <span className="text-xs font-bold text-blue-300">{seg0?.progressPct ?? 0}%</span>
                      </div>
                    </div>

                    {/* Status text */}
                    <div className="text-center">
                      <p className="text-white text-sm font-semibold mb-1">جارٍ معالجة الترجمة</p>
                      <AnimatePresence mode="wait">
                        <motion.p
                          key={seg0?.progress}
                          initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                          className="text-zinc-400 text-xs leading-relaxed"
                        >{seg0?.progress ?? "..."}</motion.p>
                      </AnimatePresence>
                    </div>

                    {/* Progress bar */}
                    <div className="w-full max-w-xs h-1.5 bg-zinc-700 rounded-full overflow-hidden">
                      <motion.div
                        className="h-full bg-gradient-to-l from-blue-500 to-purple-500 rounded-full"
                        animate={{ width: `${seg0?.progressPct ?? 0}%` }}
                        transition={{ duration: 0.4 }}
                      />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* ── Ready-to-play overlay ─────────────── */}
              <AnimatePresence>
                {readyToPlay && (
                  <motion.div
                    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                    className="absolute inset-0 z-10 bg-black/60 backdrop-blur-sm flex flex-col items-center justify-center gap-4"
                  >
                    <motion.button
                      onClick={handleTapPlay}
                      whileTap={{ scale: 0.93 }}
                      className="w-20 h-20 rounded-full bg-blue-500 hover:bg-blue-400 flex items-center justify-center shadow-2xl shadow-blue-500/40"
                    >
                      <svg viewBox="0 0 24 24" fill="white" className="w-9 h-9 translate-x-0.5">
                        <path d="M8 5v14l11-7z" />
                      </svg>
                    </motion.button>
                    <p className="text-white font-semibold text-sm">اضغط لبدء التشغيل بالصوت العربي</p>
                    <p className="text-zinc-400 text-xs">✅ الترجمة جاهزة — {seg0?.sentences?.length ?? 0} جملة</p>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* ── Controls card ─────────────────────── */}
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 flex flex-col gap-3">
              <div className="flex flex-col sm:flex-row gap-2.5">
                <div className="flex-1">
                  <Label className="text-[11px] text-zinc-500 mb-1 block">الصوت</Label>
                  <Select value={selectedVoice} onValueChange={setSelectedVoice} disabled={isFirstProcessing}>
                    <SelectTrigger className="bg-zinc-800 border-zinc-700 text-zinc-200 text-xs h-9 rounded-lg w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-900 border-zinc-700 max-h-56">
                      {voices.length > 0 ? voices.map(v => (
                        <SelectItem key={v.id} value={v.id} className="text-zinc-200 text-xs">{v.name}</SelectItem>
                      )) : (
                        <>
                          <SelectItem value="ar-SA-HamedNeural" className="text-xs">🇸🇦 حامد - السعودية</SelectItem>
                          <SelectItem value="ar-SA-ZariyahNeural" className="text-xs">🇸🇦 ذرية - السعودية</SelectItem>
                          <SelectItem value="ar-EG-ShakirNeural" className="text-xs">🇪🇬 شاكر - مصر</SelectItem>
                          <SelectItem value="ar-EG-SalmaNeural" className="text-xs">🇪🇬 سلمى - مصر</SelectItem>
                          <SelectItem value="ar-IQ-BasselNeural" className="text-xs">🇮🇶 باسل - العراق</SelectItem>
                          <SelectItem value="ar-IQ-RanaNeural" className="text-xs">🇮🇶 رنا - العراق</SelectItem>
                          <SelectItem value="ar-KW-FahedNeural" className="text-xs">🇰🇼 فهد - الكويت</SelectItem>
                          <SelectItem value="ar-KW-NouraNeural" className="text-xs">🇰🇼 نورا - الكويت</SelectItem>
                        </>
                      )}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex-1">
                  <Label className="text-[11px] text-zinc-500 mb-1 block">محرك الترجمة</Label>
                  <Select value={translationEngine} onValueChange={setTranslationEngine} disabled={isFirstProcessing}>
                    <SelectTrigger className="bg-zinc-800 border-zinc-700 text-zinc-200 text-xs h-9 rounded-lg w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-900 border-zinc-700">
                      <SelectItem value="google" className="text-xs">🌍 Google Translate</SelectItem>
                      <SelectItem value="pollinations" className="text-xs">🤖 Pollinations AI</SelectItem>
                      <SelectItem value="openai" className="text-xs">✨ OpenAI GPT</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <Button
                onClick={handleStartTranslation}
                disabled={isFirstProcessing}
                className="w-full h-11 rounded-xl font-bold text-base bg-gradient-to-l from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500"
              >
                {isFirstProcessing ? (
                  <span className="flex items-center gap-2">
                    <motion.span animate={{ rotate: 360 }} transition={{ repeat: Infinity, duration: 1, ease: "linear" }}>⚙️</motion.span>
                    جارٍ المعالجة...
                  </span>
                ) : "🚀 ابدأ الترجمة"}
              </Button>

              {/* Segments progress list */}
              <AnimatePresence>
                {allSegs.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
                    className="flex flex-col gap-1.5 pt-2 border-t border-zinc-800"
                  >
                    {allSegs.map(seg => (
                      <div key={seg.segStart} className="flex items-center gap-2">
                        <span className="text-[10px] text-zinc-600 w-14 shrink-0">
                          {Math.floor(seg.segStart / 60)}:{String(seg.segStart % 60).padStart(2, "0")} →
                        </span>
                        <div className="flex-1 h-1 bg-zinc-800 rounded-full overflow-hidden">
                          <motion.div
                            className={`h-full rounded-full ${
                              seg.status === "completed" ? "bg-green-500" :
                              seg.status === "failed" ? "bg-red-500" : "bg-blue-500"
                            }`}
                            animate={{ width: `${seg.progressPct}%` }}
                            transition={{ duration: 0.4 }}
                          />
                        </div>
                        <span className={`text-[10px] w-8 text-right shrink-0 ${
                          seg.status === "completed" ? "text-green-400" :
                          seg.status === "failed" ? "text-red-400" : "text-zinc-500"
                        }`}>
                          {seg.status === "completed" ? "✓" :
                           seg.status === "failed" ? "✕" : `${seg.progressPct}%`}
                        </span>
                        {activeSegStart === seg.segStart && (
                          <span className="text-[10px] text-blue-400 shrink-0">▶</span>
                        )}
                      </div>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* ── Current sentence ───────────────────── */}
            <AnimatePresence>
              {(isPlaying || isFirstProcessing) && (
                <motion.div
                  initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                  className="bg-zinc-900 border border-zinc-800 rounded-2xl px-4 py-3.5 min-h-[68px] flex flex-col justify-center"
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[11px] text-zinc-500">الجملة الحالية</span>
                    {allSentences.length > 0 && (
                      <span className="text-[11px] text-zinc-600">{allSentences.length} جملة</span>
                    )}
                  </div>
                  <AnimatePresence mode="wait">
                    {currentSentence ? (
                      <motion.div
                        key={currentSentence.start}
                        initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }}
                        transition={{ duration: 0.15 }}
                      >
                        <p className="text-base font-semibold text-white leading-snug">{currentSentence.arabic}</p>
                        <p className="text-[11px] text-zinc-500 mt-0.5" dir="ltr">{currentSentence.text}</p>
                      </motion.div>
                    ) : (
                      <p className="text-zinc-600 text-sm">
                        {isFirstProcessing ? "جارٍ معالجة الجمل..." : "سيظهر النص هنا أثناء التشغيل"}
                      </p>
                    )}
                  </AnimatePresence>
                </motion.div>
              )}
            </AnimatePresence>

            {/* ── Sentences list ─────────────────────── */}
            <AnimatePresence>
              {allSentences.length > 0 && (
                <motion.div
                  initial={{ opacity: 0 }} animate={{ opacity: 1 }}
                  className="bg-zinc-900 border border-zinc-800 rounded-2xl p-3"
                >
                  <p className="text-[11px] text-zinc-500 font-medium mb-2 px-1">الجمل المترجمة</p>
                  <div className="flex flex-col gap-1 max-h-52 overflow-y-auto">
                    {allSentences.map((s, idx) => {
                      const active = currentSentence?.start === s.start;
                      return (
                        <motion.div
                          key={`${s.start}-${idx}`}
                          initial={{ opacity: 0 }} animate={{ opacity: 1 }}
                          transition={{ delay: idx * 0.015 }}
                          onClick={() => {
                            playerRef.current?.seekTo(s.start, true);
                            const audio = getActiveAudio();
                            if (audio) {
                              const seg = activeSegStartRef.current ?? 0;
                              audio.currentTime = Math.max(0, s.start - seg);
                            }
                          }}
                          className={`px-3 py-2 rounded-xl cursor-pointer transition-all ${
                            active ? "bg-blue-600/20 border border-blue-500/40" : "hover:bg-zinc-800 border border-transparent"
                          }`}
                        >
                          <p className={`text-sm leading-snug ${active ? "text-blue-200" : "text-zinc-300"}`}>{s.arabic}</p>
                          <p className="text-[10px] text-zinc-600 mt-0.5" dir="ltr">{s.start.toFixed(1)}s — {s.text.slice(0, 45)}</p>
                        </motion.div>
                      );
                    })}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

          </div>
        )}

        {/* ── Cookies panel ─────────────────────────── */}
        <AnimatePresence>
          {showCookiesPanel && (
            <motion.div
              initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 6 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4"
            >
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-medium text-zinc-200">🍪 كوكيز يوتيوب</h3>
                <button onClick={() => setShowCookiesPanel(false)} className="text-zinc-500 hover:text-zinc-300 text-lg">×</button>
              </div>
              <p className="text-xs text-zinc-600 mb-2 leading-relaxed">
                إذا ظهر خطأ "تسجيل الدخول" استخدم امتداد "Get cookies.txt" والصق المحتوى هنا.
              </p>
              <textarea
                value={cookiesText} onChange={e => setCookiesText(e.target.value)}
                placeholder="# Netscape HTTP Cookie File..."
                className="w-full h-24 bg-zinc-800 border border-zinc-700 rounded-lg p-2.5 text-xs font-mono text-zinc-300 placeholder:text-zinc-600 resize-none focus:outline-none"
                dir="ltr"
              />
              <div className="flex gap-2 mt-2.5">
                <Button onClick={handleSaveCookies} className="bg-green-700 hover:bg-green-600 text-white text-xs h-8">💾 حفظ</Button>
                {hasCookies && (
                  <Button onClick={handleDeleteCookies} variant="outline" className="border-red-800 text-red-400 text-xs h-8">🗑️ حذف</Button>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      <footer className="py-2 text-center text-[10px] text-zinc-800">
        Whisper · Edge TTS · ffmpeg
      </footer>
    </div>
  );
}
