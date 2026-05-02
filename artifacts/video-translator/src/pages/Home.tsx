import { useState, useEffect, useRef, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { PipelineBar } from "@/components/pipeline-bar";
import { useYouTubePlayer, YT_STATE, type YTPlayer } from "@/hooks/use-youtube-player";

const API_BASE = "/api";

// ─── Types ─────────────────────────────────────────────────────────────────────

interface Sentence {
  start: number;
  end: number;
  text: string;
  arabic: string;
}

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

interface TtsVoice {
  id: string;
  name: string;
  lang: string;
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

function extractVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") return u.pathname.slice(1).split("?")[0];
    if (u.searchParams.has("v")) return u.searchParams.get("v");
  } catch {}
  return null;
}

// ─── Constants ─────────────────────────────────────────────────────────────────

const SEGMENT_DURATION = 60;
const SYNC_THRESHOLD = 0.8;
const SYNC_INTERVAL_MS = 250;
const DEFAULT_VOICE = "ar-SA-HamedNeural";
const DEFAULT_ENGINE = "google";

// ─── Component ─────────────────────────────────────────────────────────────────

export default function Home() {
  const { toast } = useToast();

  // Input
  const [videoUrl, setVideoUrl] = useState("");
  const [selectedVoice, setSelectedVoice] = useState(DEFAULT_VOICE);
  const [translationEngine, setTranslationEngine] = useState(DEFAULT_ENGINE);
  const [voices, setVoices] = useState<TtsVoice[]>([]);
  const [hasCookies, setHasCookies] = useState(false);
  const [cookiesText, setCookiesText] = useState("");
  const [showCookiesPanel, setShowCookiesPanel] = useState(false);

  // Video
  const [videoId, setVideoId] = useState<string | null>(null);
  const playerRef = useRef<YTPlayer | null>(null);
  const videoTimeRef = useRef(0);

  // Processing state
  const [isProcessing, setIsProcessing] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Audio
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isAudioReady, setIsAudioReady] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const syncIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioOffsetRef = useRef(0);     // startTime of the current segment
  const segmentCacheRef = useRef<Map<string, string>>(new Map());  // cacheKey → audioURL

  // Sync badge — debounced to avoid repeated shows
  const [syncStatus, setSyncStatus] = useState<"synced" | "drifted" | "seeking">("synced");
  const isCorrectingRef = useRef(false);

  // Current sentence display
  const [currentSentence, setCurrentSentence] = useState<Sentence | null>(null);
  const sentencesRef = useRef<Sentence[]>([]);

  // ── Load voices + cookies status ─────────────────────────────────────────────

  useEffect(() => {
    fetch(`${API_BASE}/translate/models`)
      .then(r => r.json())
      .then(d => { if (d.voices) setVoices(d.voices); })
      .catch(() => {});

    fetch(`${API_BASE}/translate/cookies/status`)
      .then(r => r.json())
      .then(d => setHasCookies(!!d.hasCookies))
      .catch(() => {});
  }, []);

  // ── YouTube player ────────────────────────────────────────────────────────────

  const { playerRef: ytPlayerRef } = useYouTubePlayer({
    containerId: "yt-player-container",
    videoId,
    onReady: (p) => {
      playerRef.current = p;
    },
    onStateChange: (state) => {
      if (state === YT_STATE.PAUSED) {
        audioRef.current?.pause();
        stopSync();
      } else if (state === YT_STATE.PLAYING) {
        if (audioRef.current && isAudioReady) {
          audioRef.current.play().catch(() => {});
          startSync();
        }
      }
    },
    onError: (code) => {
      toast({ title: "خطأ في تحميل الفيديو", description: `كود الخطأ: ${code}`, variant: "destructive" });
    },
  });

  // ── Track video time for sentence display ─────────────────────────────────────

  useEffect(() => {
    const timer = setInterval(() => {
      const time = playerRef.current?.getCurrentTime() ?? 0;
      videoTimeRef.current = time;

      if (sentencesRef.current.length > 0) {
        const found = sentencesRef.current.find(
          s => time >= s.start && time < s.end
        ) ?? null;
        setCurrentSentence(found);
      }
    }, 200);
    return () => clearInterval(timer);
  }, []);

  // Keep sentencesRef in sync
  useEffect(() => {
    if (jobStatus?.sentences) {
      sentencesRef.current = jobStatus.sentences;
    }
  }, [jobStatus?.sentences]);

  // ── Sync logic ────────────────────────────────────────────────────────────────

  const getExpectedAudioTime = useCallback((videoTime: number): number => {
    return videoTime - audioOffsetRef.current;
  }, []);

  const correctDrift = useCallback((videoTime: number) => {
    const audio = audioRef.current;
    if (!audio || !isAudioReady || !playerRef.current) return;

    const state = playerRef.current.getPlayerState();
    if (state !== YT_STATE.PLAYING) return;

    const expectedTime = getExpectedAudioTime(videoTime);
    if (expectedTime < 0 || expectedTime > audio.duration + 1) return;

    const drift = Math.abs(audio.currentTime - expectedTime);

    if (drift > SYNC_THRESHOLD && !isCorrectingRef.current) {
      isCorrectingRef.current = true;
      audio.currentTime = expectedTime;
      setSyncStatus("drifted");
      setTimeout(() => {
        isCorrectingRef.current = false;
        setSyncStatus("synced");
      }, 1500);
    }
  }, [getExpectedAudioTime, isAudioReady]);

  const startSync = useCallback(() => {
    stopSync();
    syncIntervalRef.current = setInterval(() => {
      const time = playerRef.current?.getCurrentTime() ?? 0;
      correctDrift(time);
    }, SYNC_INTERVAL_MS);
  }, [correctDrift]);

  function stopSync() {
    if (syncIntervalRef.current) {
      clearInterval(syncIntervalRef.current);
      syncIntervalRef.current = null;
    }
  }

  // Seek: also sync audio + show badge once
  const seekAudioOnVideoSeek = useCallback((newVideoTime: number) => {
    const audio = audioRef.current;
    if (!audio || !isAudioReady) return;

    const newAudioTime = getExpectedAudioTime(newVideoTime);
    if (newAudioTime >= 0 && newAudioTime <= audio.duration + 1) {
      audio.currentTime = Math.max(0, newAudioTime);
      if (!isCorrectingRef.current) {
        isCorrectingRef.current = true;
        setSyncStatus("seeking");
        setTimeout(() => {
          isCorrectingRef.current = false;
          setSyncStatus("synced");
        }, 800);
      }
    }
  }, [getExpectedAudioTime, isAudioReady]);

  // ── Load audio when job completes ─────────────────────────────────────────────

  const loadAudioForJob = useCallback((audioUrl: string, startTime: number) => {
    const cacheKey = audioUrl;
    if (segmentCacheRef.current.has(cacheKey)) {
      setupAudio(segmentCacheRef.current.get(cacheKey)!, startTime);
      return;
    }
    setupAudio(`${audioUrl}`, startTime);
    segmentCacheRef.current.set(cacheKey, audioUrl);
  }, []);

  function setupAudio(url: string, startTime: number) {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = "";
      audioRef.current = null;
    }

    const audio = new Audio(url);
    audio.preload = "auto";
    audioOffsetRef.current = startTime;
    audioRef.current = audio;

    audio.addEventListener("canplaythrough", () => {
      setIsAudioReady(true);
      setIsRunning(true);
      // Sync to current video position
      const vt = playerRef.current?.getCurrentTime() ?? startTime;
      audio.currentTime = Math.max(0, vt - startTime);
      const state = playerRef.current?.getPlayerState();
      if (state === YT_STATE.PLAYING) {
        audio.play().catch(() => {});
        startSync();
      }
      toast({ title: "✅ الترجمة جاهزة", description: "تشغيل الصوت العربي المزامن" });
    }, { once: true });

    audio.addEventListener("error", () => {
      toast({ title: "خطأ في الصوت", description: "تعذر تحميل ملف الصوت", variant: "destructive" });
    });
  }

  // ── Polling ───────────────────────────────────────────────────────────────────

  const startPolling = useCallback((jId: string) => {
    if (pollingRef.current) clearInterval(pollingRef.current);

    pollingRef.current = setInterval(async () => {
      try {
        const res = await fetch(`${API_BASE}/translate/status/${jId}`);
        if (!res.ok) return;
        const data: JobStatus = await res.json();
        setJobStatus(data);

        if (data.status === "completed" && data.audioUrl) {
          clearInterval(pollingRef.current!);
          pollingRef.current = null;
          setIsProcessing(false);
          loadAudioForJob(data.audioUrl, data.startTime ?? 0);
        } else if (data.status === "failed") {
          clearInterval(pollingRef.current!);
          pollingRef.current = null;
          setIsProcessing(false);
          toast({
            title: "فشلت المعالجة",
            description: data.error ?? "حدث خطأ غير معروف",
            variant: "destructive",
          });
        }
      } catch {}
    }, 1500);
  }, [loadAudioForJob, toast]);

  // ── Process video ─────────────────────────────────────────────────────────────

  const handleProcess = useCallback(async () => {
    if (!videoUrl.trim()) {
      toast({ title: "أدخل رابط الفيديو", variant: "destructive" });
      return;
    }

    const vid = extractVideoId(videoUrl);
    if (!vid) {
      toast({ title: "رابط غير صحيح", description: "الرجاء إدخال رابط يوتيوب صحيح", variant: "destructive" });
      return;
    }

    setVideoId(vid);

    // Wait a bit for player to initialize
    await new Promise(r => setTimeout(r, 800));

    const startTime = playerRef.current?.getCurrentTime() ?? 0;

    setIsProcessing(true);
    setJobStatus(null);
    setCurrentSentence(null);
    sentencesRef.current = [];
    setIsAudioReady(false);
    setIsRunning(false);

    // Clean up previous audio
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    stopSync();

    try {
      const res = await fetch(`${API_BASE}/translate/process`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoUrl: videoUrl.trim(),
          startTime,
          voice: selectedVoice,
          translationEngine,
          forceAudioExtraction: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message ?? "فشل بدء المعالجة");
      setJobId(data.jobId);
      startPolling(data.jobId);
    } catch (err: any) {
      setIsProcessing(false);
      toast({ title: "خطأ", description: err.message, variant: "destructive" });
    }
  }, [videoUrl, selectedVoice, translationEngine, startPolling, toast]);

  // ── Cookies management ────────────────────────────────────────────────────────

  const handleSaveCookies = async () => {
    if (!cookiesText.trim()) return;
    try {
      const res = await fetch(`${API_BASE}/translate/cookies`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookies: cookiesText.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setHasCookies(true);
      setCookiesText("");
      setShowCookiesPanel(false);
      toast({ title: data.message ?? "تم حفظ الكوكيز ✅" });
    } catch (err: any) {
      toast({ title: "فشل حفظ الكوكيز", description: err.message, variant: "destructive" });
    }
  };

  const handleDeleteCookies = async () => {
    await fetch(`${API_BASE}/translate/cookies`, { method: "DELETE" });
    setHasCookies(false);
    toast({ title: "تم حذف الكوكيز" });
  };

  // ── Cleanup ───────────────────────────────────────────────────────────────────

  useEffect(() => {
    return () => {
      stopSync();
      if (pollingRef.current) clearInterval(pollingRef.current);
      audioRef.current?.pause();
    };
  }, []);

  // ── Render ────────────────────────────────────────────────────────────────────

  const isActive = isProcessing || isRunning;
  const sentencesToShow = jobStatus?.sentences ?? [];

  return (
    <div
      dir="rtl"
      className="min-h-screen bg-gradient-to-br from-zinc-950 via-zinc-900 to-blue-950 text-white flex flex-col"
    >
      {/* Header */}
      <header className="border-b border-zinc-800/60 backdrop-blur-md bg-zinc-950/40 sticky top-0 z-40">
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-2xl">🎬</span>
            <div>
              <h1 className="text-lg font-bold bg-gradient-to-l from-blue-400 to-purple-400 bg-clip-text text-transparent leading-tight">
                مترجم الفيديو
              </h1>
              <p className="text-zinc-500 text-xs">ترجمة عربية بالصوت المزامن</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Sync badge */}
            <AnimatePresence>
              {isRunning && syncStatus !== "synced" && (
                <motion.div
                  key={syncStatus}
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.8 }}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${
                    syncStatus === "drifted"
                      ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                      : "bg-blue-500/20 text-blue-300 border border-blue-500/30"
                  }`}
                >
                  {syncStatus === "drifted" ? "⚡ ضبط الصوت" : "↔️ ضبط النقطة"}
                </motion.div>
              )}
            </AnimatePresence>

            <button
              onClick={() => setShowCookiesPanel(!showCookiesPanel)}
              className={`text-xs px-2 py-1 rounded-md border transition-colors ${
                hasCookies
                  ? "border-green-600/40 text-green-400 hover:bg-green-950/30"
                  : "border-zinc-700 text-zinc-400 hover:bg-zinc-800"
              }`}
            >
              🍪 {hasCookies ? "كوكيز محفوظة" : "الكوكيز"}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-6xl mx-auto w-full px-4 py-6 flex flex-col gap-6">
        {/* URL Input */}
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 backdrop-blur-sm">
          <div className="flex gap-3">
            <Input
              value={videoUrl}
              onChange={e => setVideoUrl(e.target.value)}
              onKeyDown={e => e.key === "Enter" && handleProcess()}
              placeholder="الصق رابط الفيديو من يوتيوب..."
              className="flex-1 bg-zinc-800/60 border-zinc-700 text-white placeholder:text-zinc-500 text-sm h-10"
              dir="ltr"
            />
            <Button
              onClick={handleProcess}
              disabled={isProcessing || !videoUrl.trim()}
              className="bg-gradient-to-l from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 text-white font-medium px-5 h-10 rounded-xl"
            >
              {isProcessing ? (
                <span className="flex items-center gap-2">
                  <motion.span
                    animate={{ rotate: 360 }}
                    transition={{ repeat: Infinity, duration: 1, ease: "linear" }}
                    className="inline-block"
                  >⚙️</motion.span>
                  جارٍ المعالجة...
                </span>
              ) : "🚀 ترجمة"}
            </Button>
          </div>

          {/* Settings row */}
          <div className="flex flex-wrap gap-3 mt-4">
            <div className="flex-1 min-w-[200px]">
              <Label className="text-xs text-zinc-400 mb-1 block">الصوت</Label>
              <Select value={selectedVoice} onValueChange={setSelectedVoice}>
                <SelectTrigger className="bg-zinc-800/60 border-zinc-700 text-zinc-200 text-sm h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-zinc-900 border-zinc-700">
                  {voices.length > 0
                    ? voices.map(v => (
                      <SelectItem key={v.id} value={v.id} className="text-zinc-200">
                        {v.name}
                      </SelectItem>
                    ))
                    : (
                      <>
                        <SelectItem value="ar-SA-HamedNeural">🇸🇦 حامد - السعودية</SelectItem>
                        <SelectItem value="ar-SA-ZariyahNeural">🇸🇦 ذرية - السعودية</SelectItem>
                        <SelectItem value="ar-EG-ShakirNeural">🇪🇬 شاكر - مصر</SelectItem>
                        <SelectItem value="ar-EG-SalmaNeural">🇪🇬 سلمى - مصر</SelectItem>
                      </>
                    )
                  }
                </SelectContent>
              </Select>
            </div>

            <div className="flex-1 min-w-[160px]">
              <Label className="text-xs text-zinc-400 mb-1 block">محرك الترجمة</Label>
              <Select value={translationEngine} onValueChange={setTranslationEngine}>
                <SelectTrigger className="bg-zinc-800/60 border-zinc-700 text-zinc-200 text-sm h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-zinc-900 border-zinc-700">
                  <SelectItem value="google">🌍 Google Translate</SelectItem>
                  <SelectItem value="pollinations">🤖 Pollinations AI</SelectItem>
                  <SelectItem value="openai">✨ OpenAI GPT</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-end gap-1 text-xs text-zinc-500 pb-1">
              <span>📡</span>
              <span>Whisper محلي</span>
            </div>
          </div>
        </div>

        {/* Main Content Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
          {/* Video Player */}
          <div className="lg:col-span-3">
            <div
              id="yt-player-container"
              className="relative w-full rounded-2xl overflow-hidden bg-zinc-900 border border-zinc-800"
              style={{ paddingTop: "56.25%" }}
            >
              {!videoId && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-zinc-600">
                  <span className="text-5xl mb-3">📹</span>
                  <p className="text-sm">الصق رابط فيديو يوتيوب للبدء</p>
                </div>
              )}
            </div>
          </div>

          {/* Right Panel */}
          <div className="lg:col-span-2 flex flex-col gap-4">
            {/* Pipeline / Progress */}
            <AnimatePresence>
              {(isProcessing || jobStatus) && (
                <motion.div
                  initial={{ opacity: 0, y: -10 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4"
                >
                  <div className="flex items-center gap-2 mb-3">
                    <span className="text-sm font-medium text-zinc-300">التقدم</span>
                    {isProcessing && (
                      <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
                    )}
                  </div>
                  <PipelineBar
                    status={jobStatus?.status ?? "pending"}
                    progress={jobStatus?.progress ?? "في الانتظار..."}
                  />
                </motion.div>
              )}
            </AnimatePresence>

            {/* Current Sentence Display */}
            <AnimatePresence>
              {(isRunning || sentencesToShow.length > 0) && (
                <motion.div
                  initial={{ opacity: 0, y: -10 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4 flex-1 min-h-[120px] flex flex-col"
                >
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-medium text-zinc-400">الجملة الحالية</span>
                    <span className="text-xs text-zinc-600">
                      {sentencesToShow.length > 0 && `${sentencesToShow.length} جملة`}
                    </span>
                  </div>

                  <AnimatePresence mode="wait">
                    {currentSentence ? (
                      <motion.div
                        key={currentSentence.arabic}
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -6 }}
                        transition={{ duration: 0.2 }}
                        className="flex flex-col gap-2 flex-1 justify-center"
                      >
                        <p className="text-base font-semibold text-white leading-relaxed text-right">
                          {currentSentence.arabic}
                        </p>
                        <p className="text-xs text-zinc-500 leading-relaxed text-left" dir="ltr">
                          {currentSentence.text}
                        </p>
                      </motion.div>
                    ) : (
                      <motion.div
                        key="waiting"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="flex-1 flex items-center justify-center"
                      >
                        <p className="text-zinc-600 text-sm">
                          {isProcessing ? "جارٍ معالجة الجمل..." : "سيظهر النص هنا أثناء التشغيل"}
                        </p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Sentences scroll list */}
            <AnimatePresence>
              {sentencesToShow.length > 0 && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4 max-h-64 overflow-y-auto"
                >
                  <p className="text-xs font-medium text-zinc-400 mb-3">قائمة الجمل</p>
                  <div className="flex flex-col gap-2">
                    {sentencesToShow.map((s, idx) => {
                      const isCurrent = currentSentence?.arabic === s.arabic;
                      return (
                        <motion.div
                          key={idx}
                          initial={{ opacity: 0, x: 10 }}
                          animate={{ opacity: 1, x: 0 }}
                          transition={{ delay: idx * 0.03 }}
                          onClick={() => {
                            playerRef.current?.seekTo(s.start, true);
                            seekAudioOnVideoSeek(s.start);
                          }}
                          className={`p-2 rounded-lg cursor-pointer transition-all ${
                            isCurrent
                              ? "bg-blue-600/20 border border-blue-500/40"
                              : "hover:bg-zinc-800/60 border border-transparent"
                          }`}
                        >
                          <p className={`text-xs leading-relaxed ${isCurrent ? "text-blue-200" : "text-zinc-300"}`}>
                            {s.arabic}
                          </p>
                          <p className="text-[10px] text-zinc-600 mt-0.5" dir="ltr">
                            {s.start.toFixed(1)}s — {s.text.slice(0, 40)}
                          </p>
                        </motion.div>
                      );
                    })}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* Cookies Panel */}
        <AnimatePresence>
          {showCookiesPanel && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-5"
            >
              <div className="flex items-center justify-between mb-3">
                <h3 className="font-medium text-zinc-200">🍪 كوكيز يوتيوب</h3>
                <button
                  onClick={() => setShowCookiesPanel(false)}
                  className="text-zinc-500 hover:text-zinc-300 text-lg"
                >×</button>
              </div>
              <p className="text-xs text-zinc-500 mb-3 leading-relaxed">
                إذا ظهر خطأ "تسجيل الدخول"، احضر ملف الكوكيز من المتصفح (امتداد Get cookies.txt) والصقه هنا.
              </p>
              <textarea
                value={cookiesText}
                onChange={e => setCookiesText(e.target.value)}
                placeholder="# Netscape HTTP Cookie File..."
                className="w-full h-28 bg-zinc-800/60 border border-zinc-700 rounded-lg p-3 text-xs font-mono text-zinc-300 placeholder:text-zinc-600 resize-none"
                dir="ltr"
              />
              <div className="flex gap-2 mt-3">
                <Button
                  onClick={handleSaveCookies}
                  className="bg-green-700 hover:bg-green-600 text-white text-sm"
                >
                  💾 حفظ الكوكيز
                </Button>
                {hasCookies && (
                  <Button
                    onClick={handleDeleteCookies}
                    variant="outline"
                    className="border-red-800 text-red-400 hover:bg-red-950/30 text-sm"
                  >
                    🗑️ حذف
                  </Button>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* Footer */}
      <footer className="border-t border-zinc-800/40 py-3 text-center text-xs text-zinc-700">
        مترجم الفيديو • Whisper محلي + Edge TTS + ffmpeg
      </footer>
    </div>
  );
}
