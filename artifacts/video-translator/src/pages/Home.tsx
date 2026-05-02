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
import { PipelineBar } from "@/components/pipeline-bar";
import {
  useYouTubePlayer, YT_STATE, type YTPlayer,
} from "@/hooks/use-youtube-player";

const API_BASE = "/api";

interface Sentence { start: number; end: number; text: string; arabic: string; }
interface JobStatus {
  jobId: string;
  status: "pending" | "processing" | "completed" | "failed";
  progress: string;
  audioUrl: string | null;
  transcript: string | null;
  translation: string | null;
  error: string | null;
  startTime: number | null;
  suggestedRate: number | null;
  audioDurationSec: number | null;
  sentences: Sentence[] | null;
  currentSentenceIdx: number | null;
}
interface TtsVoice { id: string; name: string; lang: string; }

function extractVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") return u.pathname.slice(1).split("?")[0];
    if (u.searchParams.has("v")) return u.searchParams.get("v");
  } catch {}
  return null;
}

const SYNC_THRESHOLD = 0.8;
const SYNC_INTERVAL_MS = 250;
const DEFAULT_VOICE = "ar-SA-HamedNeural";
const DEFAULT_ENGINE = "google";

export default function Home() {
  const { toast } = useToast();

  const [urlInput, setUrlInput] = useState("");
  const [videoId, setVideoId] = useState<string | null>(null);
  const [selectedVoice, setSelectedVoice] = useState(DEFAULT_VOICE);
  const [translationEngine, setTranslationEngine] = useState(DEFAULT_ENGINE);
  const [voices, setVoices] = useState<TtsVoice[]>([]);
  const [hasCookies, setHasCookies] = useState(false);
  const [cookiesText, setCookiesText] = useState("");
  const [showCookiesPanel, setShowCookiesPanel] = useState(false);

  const playerRef = useRef<YTPlayer | null>(null);

  const [isProcessing, setIsProcessing] = useState(false);
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isAudioReady, setIsAudioReady] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const syncIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioOffsetRef = useRef(0);

  const [syncStatus, setSyncStatus] = useState<"synced" | "drifted" | "seeking">("synced");
  const isCorrectingRef = useRef(false);

  const [currentSentence, setCurrentSentence] = useState<Sentence | null>(null);
  const sentencesRef = useRef<Sentence[]>([]);

  /* ── boot ─────────────────────────────────────────────────── */
  useEffect(() => {
    fetch(`${API_BASE}/translate/models`)
      .then(r => r.json()).then(d => { if (d.voices) setVoices(d.voices); }).catch(() => {});
    fetch(`${API_BASE}/translate/cookies/status`)
      .then(r => r.json()).then(d => setHasCookies(!!d.hasCookies)).catch(() => {});
  }, []);

  /* ── YT player ─────────────────────────────────────────────── */
  useYouTubePlayer({
    containerId: "yt-player-container",
    videoId,
    onReady: (p) => { playerRef.current = p; },
    onStateChange: (state) => {
      if (state === YT_STATE.PAUSED) { audioRef.current?.pause(); stopSync(); }
      else if (state === YT_STATE.PLAYING) {
        if (audioRef.current && isAudioReady) { audioRef.current.play().catch(() => {}); startSync(); }
      }
    },
    onError: (code) => {
      toast({ title: "خطأ في تحميل الفيديو", description: `كود: ${code}`, variant: "destructive" });
    },
  });

  /* ── sentence tracker ──────────────────────────────────────── */
  useEffect(() => {
    const t = setInterval(() => {
      const time = playerRef.current?.getCurrentTime() ?? 0;
      if (sentencesRef.current.length > 0)
        setCurrentSentence(sentencesRef.current.find(s => time >= s.start && time < s.end) ?? null);
    }, 200);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (jobStatus?.sentences) sentencesRef.current = jobStatus.sentences;
  }, [jobStatus?.sentences]);

  /* ── sync helpers ──────────────────────────────────────────── */
  const getExpectedAudioTime = useCallback(
    (vt: number) => vt - audioOffsetRef.current, []);

  const correctDrift = useCallback((vt: number) => {
    const audio = audioRef.current;
    if (!audio || !isAudioReady || !playerRef.current) return;
    if (playerRef.current.getPlayerState() !== YT_STATE.PLAYING) return;
    const exp = getExpectedAudioTime(vt);
    if (exp < 0 || exp > audio.duration + 1) return;
    if (Math.abs(audio.currentTime - exp) > SYNC_THRESHOLD && !isCorrectingRef.current) {
      isCorrectingRef.current = true;
      audio.currentTime = exp;
      setSyncStatus("drifted");
      setTimeout(() => { isCorrectingRef.current = false; setSyncStatus("synced"); }, 1500);
    }
  }, [getExpectedAudioTime, isAudioReady]);

  const startSync = useCallback(() => {
    stopSync();
    syncIntervalRef.current = setInterval(
      () => correctDrift(playerRef.current?.getCurrentTime() ?? 0), SYNC_INTERVAL_MS);
  }, [correctDrift]);

  function stopSync() {
    if (syncIntervalRef.current) { clearInterval(syncIntervalRef.current); syncIntervalRef.current = null; }
  }

  const seekAudioOnVideoSeek = useCallback((vt: number) => {
    const audio = audioRef.current;
    if (!audio || !isAudioReady) return;
    const at = getExpectedAudioTime(vt);
    if (at >= 0 && at <= audio.duration + 1) {
      audio.currentTime = Math.max(0, at);
      if (!isCorrectingRef.current) {
        isCorrectingRef.current = true; setSyncStatus("seeking");
        setTimeout(() => { isCorrectingRef.current = false; setSyncStatus("synced"); }, 800);
      }
    }
  }, [getExpectedAudioTime, isAudioReady]);

  /* ── audio setup ───────────────────────────────────────────── */
  function setupAudio(url: string, startTime: number) {
    if (audioRef.current) { audioRef.current.pause(); audioRef.current.src = ""; audioRef.current = null; }
    const audio = new Audio(url);
    audio.preload = "auto";
    audioOffsetRef.current = startTime;
    audioRef.current = audio;

    audio.addEventListener("canplaythrough", () => {
      setIsAudioReady(true);
      setIsRunning(true);
      const vt = playerRef.current?.getCurrentTime() ?? startTime;
      audio.currentTime = Math.max(0, vt - startTime);
      // auto-play + unmute video after processing
      playerRef.current?.unMute?.();
      playerRef.current?.setVolume?.(0); // mute YT video, keep audio in sync
      playerRef.current?.playVideo?.();
      audio.play().catch(() => {});
      startSync();
      toast({ title: "✅ الترجمة جاهزة", description: "يتم تشغيل الفيديو مع الصوت العربي" });
    }, { once: true });

    audio.addEventListener("error", () => {
      toast({ title: "خطأ في الصوت", description: "تعذّر تحميل ملف الصوت", variant: "destructive" });
    });
  }

  /* ── polling ───────────────────────────────────────────────── */
  const startPolling = useCallback((jId: string) => {
    if (pollingRef.current) clearInterval(pollingRef.current);
    pollingRef.current = setInterval(async () => {
      try {
        const res = await fetch(`${API_BASE}/translate/status/${jId}`);
        if (!res.ok) return;
        const data: JobStatus = await res.json();
        setJobStatus(data);

        if (data.status === "completed" && data.audioUrl) {
          clearInterval(pollingRef.current!); pollingRef.current = null;
          setIsProcessing(false);
          setupAudio(data.audioUrl, data.startTime ?? 0);
        } else if (data.status === "failed") {
          clearInterval(pollingRef.current!); pollingRef.current = null;
          setIsProcessing(false);
          // un-pause video on failure
          playerRef.current?.playVideo?.();
          toast({ title: "فشلت المعالجة", description: data.error ?? "حدث خطأ", variant: "destructive" });
        }
      } catch {}
    }, 1500);
  }, [toast]);

  /* ── load video ────────────────────────────────────────────── */
  const handleLoadVideo = useCallback(() => {
    const vid = extractVideoId(urlInput.trim());
    if (!vid) {
      toast({ title: "رابط غير صحيح", description: "الرجاء إدخال رابط يوتيوب صحيح", variant: "destructive" });
      return;
    }
    setVideoId(vid);
    setJobStatus(null); setCurrentSentence(null);
    sentencesRef.current = [];
    setIsAudioReady(false); setIsRunning(false);
    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; }
    stopSync();
  }, [urlInput, toast]);

  /* ── process ───────────────────────────────────────────────── */
  const handleProcess = useCallback(async () => {
    if (!videoId) { toast({ title: "حمّل الفيديو أولاً", variant: "destructive" }); return; }

    const startTime = playerRef.current?.getCurrentTime() ?? 0;

    // pause video while processing
    playerRef.current?.pauseVideo?.();

    setIsProcessing(true);
    setJobStatus(null); setCurrentSentence(null);
    sentencesRef.current = [];
    setIsAudioReady(false); setIsRunning(false);
    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; }
    stopSync();

    try {
      const res = await fetch(`${API_BASE}/translate/process`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoUrl: urlInput.trim(), startTime,
          voice: selectedVoice, translationEngine,
          forceAudioExtraction: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message ?? "فشل بدء المعالجة");
      startPolling(data.jobId);
    } catch (err: any) {
      setIsProcessing(false);
      playerRef.current?.playVideo?.();
      toast({ title: "خطأ", description: err.message, variant: "destructive" });
    }
  }, [videoId, urlInput, selectedVoice, translationEngine, startPolling, toast]);

  /* ── cookies ───────────────────────────────────────────────── */
  const handleSaveCookies = async () => {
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
      toast({ title: "فشل حفظ الكوكيز", description: err.message, variant: "destructive" });
    }
  };

  const handleDeleteCookies = async () => {
    await fetch(`${API_BASE}/translate/cookies`, { method: "DELETE" });
    setHasCookies(false); toast({ title: "تم حذف الكوكيز" });
  };

  /* ── cleanup ───────────────────────────────────────────────── */
  useEffect(() => () => {
    stopSync();
    if (pollingRef.current) clearInterval(pollingRef.current);
    audioRef.current?.pause();
  }, []);

  /* ── derived ───────────────────────────────────────────────── */
  const sentencesToShow = jobStatus?.sentences ?? [];
  const progressPct = (() => {
    if (!jobStatus) return 0;
    if (jobStatus.status === "completed") return 100;
    if (jobStatus.status === "failed") return 0;
    const prog = jobStatus.progress;
    if (prog.includes("تنزيل")) return 10;
    if (prog.includes("Whisper") || prog.includes("نموذج")) return 25;
    const m = prog.match(/(\d+)\/(\d+)/);
    if (m) return 25 + Math.round((parseInt(m[1]) / parseInt(m[2])) * 60);
    if (prog.includes("تجميع")) return 90;
    return 5;
  })();

  /* ══════════════════════════════════════════════════════════ */
  return (
    <div dir="rtl" className="min-h-screen bg-zinc-950 text-white flex flex-col">

      {/* ── Header ────────────────────────────────────────── */}
      <header className="border-b border-zinc-800 bg-zinc-950/95 backdrop-blur sticky top-0 z-40 px-3 py-2.5 flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <span className="text-lg">🎬</span>
          <span className="font-bold text-sm sm:text-base bg-gradient-to-l from-blue-400 to-purple-400 bg-clip-text text-transparent">
            مترجم الفيديو
          </span>
        </div>
        <div className="flex items-center gap-2">
          <AnimatePresence>
            {isRunning && syncStatus !== "synced" && (
              <motion.div
                key={syncStatus}
                initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }}
                className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                  syncStatus === "drifted"
                    ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                    : "bg-blue-500/20 text-blue-300 border border-blue-500/30"}`}
              >
                {syncStatus === "drifted" ? "⚡ ضبط" : "↔️ نقطة"}
              </motion.div>
            )}
          </AnimatePresence>
          <button
            onClick={() => setShowCookiesPanel(v => !v)}
            className={`text-xs px-2 py-1 rounded border transition-colors ${
              hasCookies ? "border-green-700/50 text-green-400" : "border-zinc-700 text-zinc-500 hover:text-zinc-300"}`}
          >
            🍪 {hasCookies ? "كوكيز ✓" : "كوكيز"}
          </button>
        </div>
      </header>

      <main className="flex-1 w-full max-w-2xl mx-auto px-3 py-4 flex flex-col gap-4">

        {/* ── URL bar ───────────────────────────────────────── */}
        <div className="flex gap-2">
          <Input
            value={urlInput}
            onChange={e => setUrlInput(e.target.value)}
            onKeyDown={e => e.key === "Enter" && handleLoadVideo()}
            placeholder="الصق رابط يوتيوب هنا..."
            className="flex-1 h-11 bg-zinc-900 border-zinc-700 text-white placeholder:text-zinc-600 text-sm rounded-xl"
            dir="ltr"
          />
          <Button
            onClick={handleLoadVideo}
            disabled={!urlInput.trim()}
            className="h-11 px-4 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-sm font-medium shrink-0"
          >
            تحميل
          </Button>
        </div>

        {/* ── No video placeholder ──────────────────────────── */}
        <AnimatePresence mode="wait">
          {!videoId ? (
            <motion.div
              key="placeholder"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              className="flex flex-col items-center justify-center py-20 text-zinc-700 gap-3"
            >
              <span className="text-5xl">📹</span>
              <p className="text-sm text-center">الصق رابط يوتيوب واضغط "تحميل"</p>
            </motion.div>
          ) : (
            <motion.div
              key="player"
              initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
              className="flex flex-col gap-4"
            >
              {/* ── Video player with overlay ─────────────── */}
              <div className="relative w-full rounded-2xl overflow-hidden bg-black border border-zinc-800" style={{ aspectRatio: "16/9" }}>
                <div id="yt-player-container" className="absolute inset-0 w-full h-full" />

                {/* Processing overlay inside video */}
                <AnimatePresence>
                  {isProcessing && (
                    <motion.div
                      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                      className="absolute inset-0 bg-black/75 backdrop-blur-sm flex flex-col items-center justify-center gap-4 z-10"
                    >
                      {/* Spinner */}
                      <motion.div
                        animate={{ rotate: 360 }}
                        transition={{ repeat: Infinity, duration: 1.2, ease: "linear" }}
                        className="w-12 h-12 rounded-full border-4 border-zinc-700 border-t-blue-400"
                      />

                      {/* Progress text */}
                      <p className="text-white text-sm font-medium text-center px-6 leading-relaxed">
                        {jobStatus?.progress ?? "جارٍ التحضير..."}
                      </p>

                      {/* Progress bar */}
                      <div className="w-2/3 h-1.5 bg-zinc-700 rounded-full overflow-hidden">
                        <motion.div
                          className="h-full bg-gradient-to-l from-blue-500 to-purple-500 rounded-full"
                          animate={{ width: `${progressPct}%` }}
                          transition={{ duration: 0.5 }}
                        />
                      </div>
                      <p className="text-zinc-400 text-xs">{progressPct}%</p>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* ── Controls below video ──────────────────── */}
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 flex flex-col gap-3">
                <div className="flex flex-col sm:flex-row gap-3">
                  {/* Voice */}
                  <div className="flex-1">
                    <Label className="text-xs text-zinc-500 mb-1.5 block">الصوت</Label>
                    <Select value={selectedVoice} onValueChange={setSelectedVoice} disabled={isProcessing}>
                      <SelectTrigger className="bg-zinc-800 border-zinc-700 text-zinc-200 text-sm h-9 rounded-lg w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-zinc-900 border-zinc-700">
                        {voices.length > 0 ? voices.map(v => (
                          <SelectItem key={v.id} value={v.id} className="text-zinc-200">{v.name}</SelectItem>
                        )) : (
                          <>
                            <SelectItem value="ar-SA-HamedNeural">🇸🇦 حامد - السعودية</SelectItem>
                            <SelectItem value="ar-SA-ZariyahNeural">🇸🇦 ذرية - السعودية</SelectItem>
                            <SelectItem value="ar-EG-ShakirNeural">🇪🇬 شاكر - مصر</SelectItem>
                            <SelectItem value="ar-EG-SalmaNeural">🇪🇬 سلمى - مصر</SelectItem>
                            <SelectItem value="ar-IQ-BasselNeural">🇮🇶 باسل - العراق</SelectItem>
                            <SelectItem value="ar-IQ-RanaNeural">🇮🇶 رنا - العراق</SelectItem>
                            <SelectItem value="ar-KW-FahedNeural">🇰🇼 فهد - الكويت</SelectItem>
                            <SelectItem value="ar-KW-NouraNeural">🇰🇼 نورا - الكويت</SelectItem>
                          </>
                        )}
                      </SelectContent>
                    </Select>
                  </div>

                  {/* Engine */}
                  <div className="flex-1">
                    <Label className="text-xs text-zinc-500 mb-1.5 block">محرك الترجمة</Label>
                    <Select value={translationEngine} onValueChange={setTranslationEngine} disabled={isProcessing}>
                      <SelectTrigger className="bg-zinc-800 border-zinc-700 text-zinc-200 text-sm h-9 rounded-lg w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-zinc-900 border-zinc-700">
                        <SelectItem value="google">🌍 Google Translate</SelectItem>
                        <SelectItem value="pollinations">🤖 Pollinations AI</SelectItem>
                        <SelectItem value="openai">✨ OpenAI GPT</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* Start button */}
                <Button
                  onClick={handleProcess}
                  disabled={isProcessing}
                  className="w-full h-11 rounded-xl bg-gradient-to-l from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 text-white font-bold text-base"
                >
                  {isProcessing ? (
                    <span className="flex items-center gap-2 justify-center">
                      <motion.span animate={{ rotate: 360 }} transition={{ repeat: Infinity, duration: 1, ease: "linear" }} className="inline-block">⚙️</motion.span>
                      جارٍ المعالجة...
                    </span>
                  ) : "🚀 ابدأ الترجمة"}
                </Button>

                {/* Pipeline stages (only after processing starts) */}
                <AnimatePresence>
                  {jobStatus && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
                      className="pt-2 border-t border-zinc-800"
                    >
                      <PipelineBar status={jobStatus.status} progress={jobStatus.progress} />
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* ── Current sentence ──────────────────────── */}
              <AnimatePresence>
                {(isRunning || isProcessing) && (
                  <motion.div
                    initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                    className="bg-zinc-900 border border-zinc-800 rounded-2xl px-5 py-4 min-h-[72px] flex flex-col justify-center"
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-xs text-zinc-500">الجملة الحالية</span>
                      {sentencesToShow.length > 0 && (
                        <span className="text-xs text-zinc-600">{sentencesToShow.length} جملة</span>
                      )}
                    </div>
                    <AnimatePresence mode="wait">
                      {currentSentence ? (
                        <motion.div
                          key={currentSentence.arabic}
                          initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
                          transition={{ duration: 0.15 }}
                        >
                          <p className="text-base font-semibold text-white leading-relaxed">{currentSentence.arabic}</p>
                          <p className="text-xs text-zinc-500 mt-0.5" dir="ltr">{currentSentence.text}</p>
                        </motion.div>
                      ) : (
                        <motion.p key="idle" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="text-zinc-600 text-sm">
                          {isProcessing ? "جارٍ معالجة الجمل..." : "سيظهر النص هنا أثناء التشغيل"}
                        </motion.p>
                      )}
                    </AnimatePresence>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* ── Sentences list ────────────────────────── */}
              <AnimatePresence>
                {sentencesToShow.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0 }} animate={{ opacity: 1 }}
                    className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4"
                  >
                    <p className="text-xs text-zinc-500 font-medium mb-3">قائمة الجمل المترجمة</p>
                    <div className="flex flex-col gap-1.5 max-h-56 overflow-y-auto">
                      {sentencesToShow.map((s, idx) => {
                        const isCurrent = currentSentence?.arabic === s.arabic;
                        return (
                          <motion.div
                            key={idx}
                            initial={{ opacity: 0, x: 6 }} animate={{ opacity: 1, x: 0 }}
                            transition={{ delay: idx * 0.02 }}
                            onClick={() => { playerRef.current?.seekTo(s.start, true); seekAudioOnVideoSeek(s.start); }}
                            className={`p-2.5 rounded-lg cursor-pointer transition-all ${
                              isCurrent
                                ? "bg-blue-600/20 border border-blue-500/40"
                                : "hover:bg-zinc-800 border border-transparent"}`}
                          >
                            <p className={`text-sm leading-relaxed ${isCurrent ? "text-blue-200" : "text-zinc-300"}`}>
                              {s.arabic}
                            </p>
                            <p className="text-[10px] text-zinc-600 mt-0.5" dir="ltr">
                              {s.start.toFixed(1)}s — {s.text.slice(0, 50)}
                            </p>
                          </motion.div>
                        );
                      })}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── Cookies panel ─────────────────────────────────── */}
        <AnimatePresence>
          {showCookiesPanel && (
            <motion.div
              initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4"
            >
              <div className="flex items-center justify-between mb-3">
                <h3 className="font-medium text-zinc-200 text-sm">🍪 كوكيز يوتيوب</h3>
                <button onClick={() => setShowCookiesPanel(false)} className="text-zinc-500 hover:text-zinc-300 text-xl leading-none">×</button>
              </div>
              <p className="text-xs text-zinc-600 mb-3 leading-relaxed">
                إذا ظهر خطأ "تسجيل الدخول" استخدم امتداد "Get cookies.txt" والصق محتواه هنا.
              </p>
              <textarea
                value={cookiesText}
                onChange={e => setCookiesText(e.target.value)}
                placeholder="# Netscape HTTP Cookie File..."
                className="w-full h-24 bg-zinc-800 border border-zinc-700 rounded-lg p-3 text-xs font-mono text-zinc-300 placeholder:text-zinc-600 resize-none focus:outline-none focus:border-zinc-500"
                dir="ltr"
              />
              <div className="flex gap-2 mt-3">
                <Button onClick={handleSaveCookies} className="bg-green-700 hover:bg-green-600 text-white text-sm">💾 حفظ</Button>
                {hasCookies && (
                  <Button onClick={handleDeleteCookies} variant="outline" className="border-red-800 text-red-400 hover:bg-red-950/30 text-sm">🗑️ حذف</Button>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      <footer className="border-t border-zinc-800/40 py-3 text-center text-[11px] text-zinc-700">
        Whisper + Edge TTS + ffmpeg
      </footer>
    </div>
  );
}
