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
  const videoTimeRef = useRef(0);

  const [isProcessing, setIsProcessing] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isAudioReady, setIsAudioReady] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const syncIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioOffsetRef = useRef(0);
  const segmentCacheRef = useRef<Map<string, string>>(new Map());

  const [syncStatus, setSyncStatus] = useState<"synced" | "drifted" | "seeking">("synced");
  const isCorrectingRef = useRef(false);

  const [currentSentence, setCurrentSentence] = useState<Sentence | null>(null);
  const sentencesRef = useRef<Sentence[]>([]);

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

  const { playerRef: ytPlayerRef } = useYouTubePlayer({
    containerId: "yt-player-container",
    videoId,
    onReady: (p) => { playerRef.current = p; },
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
      toast({ title: "خطأ في تحميل الفيديو", description: `كود: ${code}`, variant: "destructive" });
    },
  });

  useEffect(() => {
    const timer = setInterval(() => {
      const time = playerRef.current?.getCurrentTime() ?? 0;
      videoTimeRef.current = time;
      if (sentencesRef.current.length > 0) {
        const found = sentencesRef.current.find(s => time >= s.start && time < s.end) ?? null;
        setCurrentSentence(found);
      }
    }, 200);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (jobStatus?.sentences) sentencesRef.current = jobStatus.sentences;
  }, [jobStatus?.sentences]);

  const getExpectedAudioTime = useCallback((videoTime: number) => videoTime - audioOffsetRef.current, []);

  const correctDrift = useCallback((videoTime: number) => {
    const audio = audioRef.current;
    if (!audio || !isAudioReady || !playerRef.current) return;
    if (playerRef.current.getPlayerState() !== YT_STATE.PLAYING) return;
    const expectedTime = getExpectedAudioTime(videoTime);
    if (expectedTime < 0 || expectedTime > audio.duration + 1) return;
    const drift = Math.abs(audio.currentTime - expectedTime);
    if (drift > SYNC_THRESHOLD && !isCorrectingRef.current) {
      isCorrectingRef.current = true;
      audio.currentTime = expectedTime;
      setSyncStatus("drifted");
      setTimeout(() => { isCorrectingRef.current = false; setSyncStatus("synced"); }, 1500);
    }
  }, [getExpectedAudioTime, isAudioReady]);

  const startSync = useCallback(() => {
    stopSync();
    syncIntervalRef.current = setInterval(() => {
      correctDrift(playerRef.current?.getCurrentTime() ?? 0);
    }, SYNC_INTERVAL_MS);
  }, [correctDrift]);

  function stopSync() {
    if (syncIntervalRef.current) { clearInterval(syncIntervalRef.current); syncIntervalRef.current = null; }
  }

  const seekAudioOnVideoSeek = useCallback((newVideoTime: number) => {
    const audio = audioRef.current;
    if (!audio || !isAudioReady) return;
    const newAudioTime = getExpectedAudioTime(newVideoTime);
    if (newAudioTime >= 0 && newAudioTime <= audio.duration + 1) {
      audio.currentTime = Math.max(0, newAudioTime);
      if (!isCorrectingRef.current) {
        isCorrectingRef.current = true;
        setSyncStatus("seeking");
        setTimeout(() => { isCorrectingRef.current = false; setSyncStatus("synced"); }, 800);
      }
    }
  }, [getExpectedAudioTime, isAudioReady]);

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
      if (playerRef.current?.getPlayerState() === YT_STATE.PLAYING) {
        audio.play().catch(() => {});
        startSync();
      }
      toast({ title: "✅ الترجمة جاهزة", description: "الصوت العربي المزامن يعمل الآن" });
    }, { once: true });
    audio.addEventListener("error", () => {
      toast({ title: "خطأ في الصوت", description: "تعذّر تحميل ملف الصوت", variant: "destructive" });
    });
  }

  const loadAudioForJob = useCallback((audioUrl: string, startTime: number) => {
    if (segmentCacheRef.current.has(audioUrl)) {
      setupAudio(segmentCacheRef.current.get(audioUrl)!, startTime);
      return;
    }
    setupAudio(audioUrl, startTime);
    segmentCacheRef.current.set(audioUrl, audioUrl);
  }, []);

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
          loadAudioForJob(data.audioUrl, data.startTime ?? 0);
        } else if (data.status === "failed") {
          clearInterval(pollingRef.current!); pollingRef.current = null;
          setIsProcessing(false);
          toast({ title: "فشلت المعالجة", description: data.error ?? "حدث خطأ", variant: "destructive" });
        }
      } catch {}
    }, 1500);
  }, [loadAudioForJob, toast]);

  const handleLoadVideo = useCallback(() => {
    const vid = extractVideoId(urlInput.trim());
    if (!vid) {
      toast({ title: "رابط غير صحيح", description: "الرجاء إدخال رابط يوتيوب صحيح", variant: "destructive" });
      return;
    }
    setVideoId(vid);
    setJobStatus(null);
    setCurrentSentence(null);
    sentencesRef.current = [];
    setIsAudioReady(false);
    setIsRunning(false);
    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; }
    stopSync();
  }, [urlInput, toast]);

  const handleProcess = useCallback(async () => {
    if (!videoId) {
      toast({ title: "حمّل الفيديو أولاً", variant: "destructive" });
      return;
    }

    const startTime = playerRef.current?.getCurrentTime() ?? 0;

    setIsProcessing(true);
    setJobStatus(null);
    setCurrentSentence(null);
    sentencesRef.current = [];
    setIsAudioReady(false);
    setIsRunning(false);

    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; }
    stopSync();

    try {
      const res = await fetch(`${API_BASE}/translate/process`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoUrl: urlInput.trim(),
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
  }, [videoId, urlInput, selectedVoice, translationEngine, startPolling, toast]);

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
      setHasCookies(true); setCookiesText(""); setShowCookiesPanel(false);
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

  useEffect(() => {
    return () => {
      stopSync();
      if (pollingRef.current) clearInterval(pollingRef.current);
      audioRef.current?.pause();
    };
  }, []);

  const sentencesToShow = jobStatus?.sentences ?? [];

  return (
    <div dir="rtl" className="min-h-screen bg-zinc-950 text-white flex flex-col">

      {/* ── Header ── */}
      <header className="border-b border-zinc-800 bg-zinc-950 px-4 py-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-xl">🎬</span>
          <span className="font-bold text-base bg-gradient-to-l from-blue-400 to-purple-400 bg-clip-text text-transparent">
            مترجم الفيديو
          </span>
          <span className="text-zinc-600 text-xs hidden sm:inline">— ترجمة عربية بالصوت المزامن</span>
        </div>

        <div className="flex items-center gap-2">
          <AnimatePresence>
            {isRunning && syncStatus !== "synced" && (
              <motion.div
                key={syncStatus}
                initial={{ opacity: 0, scale: 0.85 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.85 }}
                className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                  syncStatus === "drifted"
                    ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                    : "bg-blue-500/20 text-blue-300 border border-blue-500/30"
                }`}
              >
                {syncStatus === "drifted" ? "⚡ ضبط" : "↔️ نقطة"}
              </motion.div>
            )}
          </AnimatePresence>
          <button
            onClick={() => setShowCookiesPanel(!showCookiesPanel)}
            className={`text-xs px-2 py-1 rounded border transition-colors ${
              hasCookies ? "border-green-700/50 text-green-400" : "border-zinc-700 text-zinc-500 hover:text-zinc-300"
            }`}
          >
            🍪 {hasCookies ? "كوكيز ✓" : "كوكيز"}
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-5xl mx-auto w-full px-4 py-6 flex flex-col gap-5">

        {/* ── URL Bar ── */}
        <div className="flex gap-2">
          <Input
            value={urlInput}
            onChange={e => setUrlInput(e.target.value)}
            onKeyDown={e => e.key === "Enter" && handleLoadVideo()}
            placeholder="الصق رابط فيديو يوتيوب هنا..."
            className="flex-1 h-11 bg-zinc-900 border-zinc-700 text-white placeholder:text-zinc-600 text-sm rounded-xl"
            dir="ltr"
          />
          <Button
            onClick={handleLoadVideo}
            disabled={!urlInput.trim()}
            className="h-11 px-5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white border border-zinc-700 text-sm font-medium"
          >
            تحميل الفيديو
          </Button>
        </div>

        {/* ── Video + Controls ── */}
        <AnimatePresence>
          {videoId ? (
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              className="flex flex-col gap-4"
            >
              {/* 16:9 video */}
              <div className="w-full rounded-2xl overflow-hidden border border-zinc-800 bg-zinc-900" style={{ aspectRatio: "16/9" }}>
                <div id="yt-player-container" className="w-full h-full" />
              </div>

              {/* Controls below video */}
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 flex flex-col gap-4">
                <div className="flex flex-wrap gap-3">
                  <div className="flex-1 min-w-[160px]">
                    <Label className="text-xs text-zinc-500 mb-1.5 block">الصوت العربي</Label>
                    <Select value={selectedVoice} onValueChange={setSelectedVoice}>
                      <SelectTrigger className="bg-zinc-800 border-zinc-700 text-zinc-200 text-sm h-9 rounded-lg">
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
                          </>
                        )}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex-1 min-w-[140px]">
                    <Label className="text-xs text-zinc-500 mb-1.5 block">محرك الترجمة</Label>
                    <Select value={translationEngine} onValueChange={setTranslationEngine}>
                      <SelectTrigger className="bg-zinc-800 border-zinc-700 text-zinc-200 text-sm h-9 rounded-lg">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-zinc-900 border-zinc-700">
                        <SelectItem value="google">🌍 Google Translate</SelectItem>
                        <SelectItem value="pollinations">🤖 Pollinations AI</SelectItem>
                        <SelectItem value="openai">✨ OpenAI GPT</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex items-end">
                    <Button
                      onClick={handleProcess}
                      disabled={isProcessing}
                      className="h-9 px-6 rounded-lg bg-gradient-to-l from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 text-white font-semibold text-sm"
                    >
                      {isProcessing ? (
                        <span className="flex items-center gap-2">
                          <motion.span
                            animate={{ rotate: 360 }}
                            transition={{ repeat: Infinity, duration: 1, ease: "linear" }}
                          >⚙️</motion.span>
                          جارٍ المعالجة...
                        </span>
                      ) : "🚀 ابدأ الترجمة"}
                    </Button>
                  </div>
                </div>

                {/* Progress bar */}
                <AnimatePresence>
                  {(isProcessing || jobStatus) && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: "auto" }}
                      exit={{ opacity: 0, height: 0 }}
                      className="pt-3 border-t border-zinc-800"
                    >
                      <PipelineBar
                        status={jobStatus?.status ?? "pending"}
                        progress={jobStatus?.progress ?? "في الانتظار..."}
                      />
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* Current sentence display */}
              <AnimatePresence>
                {(isRunning || isProcessing) && (
                  <motion.div
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    className="bg-zinc-900 border border-zinc-800 rounded-2xl p-5 min-h-[80px] flex flex-col justify-center"
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs text-zinc-500 font-medium">الجملة الحالية</span>
                      {sentencesToShow.length > 0 && (
                        <span className="text-xs text-zinc-600">{sentencesToShow.length} جملة</span>
                      )}
                    </div>
                    <AnimatePresence mode="wait">
                      {currentSentence ? (
                        <motion.div
                          key={currentSentence.arabic}
                          initial={{ opacity: 0, y: 4 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -4 }}
                          transition={{ duration: 0.18 }}
                        >
                          <p className="text-lg font-semibold text-white leading-relaxed">{currentSentence.arabic}</p>
                          <p className="text-xs text-zinc-500 mt-1" dir="ltr">{currentSentence.text}</p>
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

              {/* Sentences scroll list */}
              <AnimatePresence>
                {sentencesToShow.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4"
                  >
                    <p className="text-xs text-zinc-500 font-medium mb-3">قائمة الجمل المترجمة</p>
                    <div className="flex flex-col gap-1.5 max-h-60 overflow-y-auto pr-1">
                      {sentencesToShow.map((s, idx) => {
                        const isCurrent = currentSentence?.arabic === s.arabic;
                        return (
                          <motion.div
                            key={idx}
                            initial={{ opacity: 0, x: 8 }}
                            animate={{ opacity: 1, x: 0 }}
                            transition={{ delay: idx * 0.02 }}
                            onClick={() => { playerRef.current?.seekTo(s.start, true); seekAudioOnVideoSeek(s.start); }}
                            className={`p-2.5 rounded-lg cursor-pointer transition-all text-right ${
                              isCurrent
                                ? "bg-blue-600/20 border border-blue-500/40"
                                : "hover:bg-zinc-800 border border-transparent"
                            }`}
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
          ) : (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="flex flex-col items-center justify-center py-24 text-zinc-700"
            >
              <span className="text-6xl mb-4">📹</span>
              <p className="text-base">الصق رابط فيديو يوتيوب في الأعلى واضغط "تحميل الفيديو"</p>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Cookies Panel */}
        <AnimatePresence>
          {showCookiesPanel && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl p-5"
            >
              <div className="flex items-center justify-between mb-3">
                <h3 className="font-medium text-zinc-200 text-sm">🍪 كوكيز يوتيوب</h3>
                <button onClick={() => setShowCookiesPanel(false)} className="text-zinc-500 hover:text-zinc-300 text-xl leading-none">×</button>
              </div>
              <p className="text-xs text-zinc-600 mb-3 leading-relaxed">
                إذا ظهر خطأ "تسجيل الدخول"، استخدم امتداد "Get cookies.txt" من المتصفح والصق محتواه هنا.
              </p>
              <textarea
                value={cookiesText}
                onChange={e => setCookiesText(e.target.value)}
                placeholder="# Netscape HTTP Cookie File..."
                className="w-full h-28 bg-zinc-800 border border-zinc-700 rounded-lg p-3 text-xs font-mono text-zinc-300 placeholder:text-zinc-600 resize-none focus:outline-none focus:border-zinc-500"
                dir="ltr"
              />
              <div className="flex gap-2 mt-3">
                <Button onClick={handleSaveCookies} className="bg-green-700 hover:bg-green-600 text-white text-sm">
                  💾 حفظ
                </Button>
                {hasCookies && (
                  <Button onClick={handleDeleteCookies} variant="outline" className="border-red-800 text-red-400 hover:bg-red-950/30 text-sm">
                    🗑️ حذف
                  </Button>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      <footer className="border-t border-zinc-800/40 py-3 text-center text-xs text-zinc-700">
        مترجم الفيديو • Whisper محلي + Edge TTS + ffmpeg
      </footer>
    </div>
  );
}
