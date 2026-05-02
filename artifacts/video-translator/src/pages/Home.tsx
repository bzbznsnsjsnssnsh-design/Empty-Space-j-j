import React, { useState, useRef, useEffect, useCallback } from 'react';
import YouTube from 'react-youtube';
import {
  Play, Square, Youtube, Volume2, Loader2, CheckCircle2,
  Cookie, ChevronDown, ChevronUp, Trash2, Globe, Gauge, Zap, Layers, BookOpen,
  SkipBack, SkipForward,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';

import { useToast } from '@/hooks/use-toast';
import { useGetTtsModels } from '@workspace/api-client-react';
import { useYoutubeUrl } from '@/hooks/use-youtube-url';
import { PipelineBar } from '@/components/pipeline-bar';

import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';

// ─── Constants ────────────────────────────────────────────────────────────────
const SEGMENT_DURATION = 60;
const POLL_MS          = 600;
const MAX_RETRIES      = 2;
const SYNC_THRESHOLD   = 0.45;
const SEEK_JUMP_THRESH = 1.5;
const PREFETCH_BEFORE  = 20;

const BUFFER_SYSTEMS = [
  { id: 'ABC', label: 'A / B / C', step: 59, overlap: 1,  desc: 'Buffer A: 0-60s | Buffer B: 59-119s | Buffer C: 118-178s' },
  { id: '2',   label: 'نظام 2',    step: 57, overlap: 3,  desc: '0-60 / 57-117 / 114-174' },
  { id: '3',   label: 'نظام 3',    step: 55, overlap: 5,  desc: '0-60 / 55-115 / 110-170' },
  { id: '4',   label: 'نظام 4',    step: 56, overlap: 4,  desc: '0-60 / 56-116 / 112-172' },
] as const;

type TranslationEngine = 'openai' | 'google' | 'pollinations';
type BufferSystemId    = typeof BUFFER_SYSTEMS[number]['id'];

interface StoredSentence {
  videoStart: number;
  videoEnd:   number;
  arabicText: string;
  audioStart: number;
  audioEnd:   number;
}

interface SegJob {
  jobId:            string;
  status:           'processing' | 'completed' | 'failed';
  audioUrl:         string | null;
  progress:         string;
  suggestedRate:    number | null;
  audioDurationSec: number | null;
  sentences:        StoredSentence[] | null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function fmt(s: number) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function segLabel(start: number) {
  return `${fmt(start)} – ${fmt(start + SEGMENT_DURATION)}`;
}

function getSegStart(videoTime: number, step: number): number {
  return Math.floor(videoTime / step) * step;
}

/**
 * Map video time (relative to segment start) → correct audio position.
 *
 * seekSnap = true  → snap to the beginning of the containing sentence
 *                    (used on seek/jump so playback always starts cleanly)
 * seekSnap = false → interpolate within the sentence
 *                    (used for drift correction during normal playback)
 */
function getAudioOffsetForVideoTime(
  sentences: StoredSentence[] | null | undefined,
  videoTimeRelToSeg: number,
  seekSnap: boolean,
): number {
  if (!sentences || sentences.length === 0) return Math.max(0, videoTimeRelToSeg);

  // Find the sentence that contains this video time
  const idx = sentences.findIndex(
    s => videoTimeRelToSeg >= s.videoStart && videoTimeRelToSeg < s.videoEnd
  );

  if (idx >= 0) {
    const s = sentences[idx];
    if (seekSnap) {
      // Jump to sentence start for clean reading
      return s.audioStart;
    }
    // Interpolate within the sentence
    const videoDur = s.videoEnd - s.videoStart;
    const audioDur = s.audioEnd - s.audioStart;
    if (videoDur > 0 && audioDur > 0) {
      const progress = (videoTimeRelToSeg - s.videoStart) / videoDur;
      return s.audioStart + progress * audioDur;
    }
    return s.audioStart;
  }

  // Before all sentences → start of first sentence
  if (videoTimeRelToSeg < sentences[0].videoStart) return sentences[0].audioStart;

  // In a gap or after last sentence → end of the last sentence before this time
  for (let i = sentences.length - 1; i >= 0; i--) {
    if (sentences[i].videoStart <= videoTimeRelToSeg) {
      // If seeking: snap to start of the next sentence (if it exists) for clean read
      if (seekSnap && i + 1 < sentences.length) return sentences[i + 1].audioStart;
      return sentences[i].audioEnd;
    }
  }

  return sentences[0].audioStart;
}

// ─── API calls ────────────────────────────────────────────────────────────────
async function postProcess(
  videoUrl: string, startTime: number, voice: string,
  translationEngine: TranslationEngine
): Promise<string> {
  const r = await fetch('/api/translate/process', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoUrl, startTime, voice, translationEngine, forceAudioExtraction: true }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'فشل الطلب');
  return d.jobId as string;
}

async function fetchStatus(jobId: string) {
  const r = await fetch(`/api/translate/status/${jobId}`);
  return r.json();
}

async function fetchCookiesStatus(): Promise<boolean> {
  try {
    const r = await fetch('/api/translate/cookies/status');
    return (await r.json()).hasCookies === true;
  } catch { return false; }
}

async function fetchVideoInfo(videoUrl: string): Promise<string | null> {
  try {
    const r = await fetch(`/api/translate/info?url=${encodeURIComponent(videoUrl)}`);
    const d = await r.json();
    return d.title ?? null;
  } catch { return null; }
}

async function postCookies(content: string): Promise<{ success: boolean; message: string }> {
  const r = await fetch('/api/translate/cookies', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies: content }),
  });
  const d = await r.json();
  if (!r.ok) return { success: false, message: d.error || 'فشل الحفظ' };
  return { success: true, message: d.message };
}

async function deleteCookiesReq() {
  await fetch('/api/translate/cookies', { method: 'DELETE' });
}

// ─── Static data ──────────────────────────────────────────────────────────────
const TRANSLATION_ENGINES: { value: TranslationEngine; label: string; description: string; free: boolean }[] = [
  { value: 'google',       label: 'Google Translate', description: 'مجاني • سريع',         free: true  },
  { value: 'pollinations', label: 'Pollinations AI',  description: 'مجاني • ذكاء اصطناعي', free: true  },
  { value: 'openai',       label: 'OpenAI GPT',       description: 'دقيق • يحتاج مفتاح',    free: false },
];

// ─── Component ────────────────────────────────────────────────────────────────
export default function Home() {
  const { toast } = useToast();
  const { url, setUrl, videoId, isValid } = useYoutubeUrl();

  // ── refs ──────────────────────────────────────────────────────────────────
  const ytRef             = useRef<any>(null);
  const audioRef          = useRef<HTMLAudioElement>(null);
  const jobsRef           = useRef<Map<number, SegJob>>(new Map());
  const activeSegRef      = useRef<number>(-1);
  const stopRequestedRef  = useRef(false);
  const waitingRef        = useRef(false);
  const kickCountRef      = useRef<Map<number, number>>(new Map());
  const lastRetryRef      = useRef<Map<number, number>>(new Map());
  const manualSpeedRef    = useRef<number>(1.0);
  const autoSpeedRef      = useRef<boolean>(true);
  const stepRef           = useRef<number>(59);
  const lastVideoTimeRef  = useRef<number>(-1);
  const playingSegRef     = useRef<number>(-1);
  const syncLoopRef       = useRef<ReturnType<typeof setInterval> | null>(null);
  // Set to true only when jumpToSentence triggers a seek — tells sync loop to snap to sentence start
  const isSentenceNavRef    = useRef(false);
  // Tracks the pending canplay listener so we can cancel it before adding a new one
  const pendingCanplayRef   = useRef<(() => void) | null>(null);
  // Tracks which segment the sync loop last handled a seek for — prevents runLoop double-load
  const seekHandledSegRef   = useRef<number>(-1);
  // Timestamp until which correctDrift should be skipped (after sentence nav clicks)
  const jumpGraceRef        = useRef<number>(0);
  // Intended video time after sentence nav — used for rapid-click support
  const intendedVideoTimeRef = useRef<number>(-1);
  // Absolute video time of the target sentence start — correctDrift waits until video reaches here
  const targetSentenceVideoTimeRef = useRef<number>(-1);

  // ── state ─────────────────────────────────────────────────────────────────
  const [jobs,               setJobs]               = useState<Map<number, SegJob>>(new Map());
  const [activeSeg,          setActiveSeg]           = useState<number>(-1);
  const [processingProgress, setProcessingProgress]  = useState('');
  const [isRunning,          setIsRunning]           = useState(false);
  const [ytReady,            setYtReady]             = useState(false);
  const [duration,           setDuration]            = useState(0);
  const [selectedVoice,      setSelectedVoice]       = useState('');
  const [selectedEngine,     setSelectedEngine]      = useState<TranslationEngine>('google');
  const [bufferSystemId,     setBufferSystemId]      = useState<BufferSystemId>('ABC');
  const [hasStarted,         setHasStarted]          = useState(false);
  const [isWaitingForProcess,setIsWaitingForProcess] = useState(false);
  const [manualSpeed,        setManualSpeed]         = useState<number>(1.0);
  const [autoSpeed,          setAutoSpeed]           = useState<boolean>(true);
  const [currentSentence,    setCurrentSentence]     = useState<string | null>(null);
  const [currentSentenceIdx, setCurrentSentenceIdx]  = useState<number>(-1);
  const [videoTitle,         setVideoTitle]          = useState<string | null>(null);
  const [showCookies,        setShowCookies]         = useState(false);
  const [cookieText,         setCookieText]          = useState('');
  const [hasCookies,         setHasCookies]          = useState(false);
  const [cookiesSaving,      setCookiesSaving]       = useState(false);

  const { data: modelsData } = useGetTtsModels();

  useEffect(() => { fetchCookiesStatus().then(setHasCookies); }, []);

  useEffect(() => {
    if (modelsData?.voices?.length && !selectedVoice)
      setSelectedVoice(modelsData.voices[0].id);
  }, [modelsData, selectedVoice]);

  useEffect(() => {
    manualSpeedRef.current = manualSpeed;
    if (!autoSpeedRef.current && audioRef.current)
      audioRef.current.playbackRate = manualSpeed;
  }, [manualSpeed]);

  useEffect(() => {
    autoSpeedRef.current = autoSpeed;
  }, [autoSpeed]);

  useEffect(() => {
    const sys = BUFFER_SYSTEMS.find(s => s.id === bufferSystemId)!;
    stepRef.current = sys.step;
  }, [bufferSystemId]);

  // ── Fetch video title when URL changes ────────────────────────────────────
  useEffect(() => {
    if (!isValid || !videoId) { setVideoTitle(null); return; }
    let cancelled = false;
    fetchVideoInfo(url).then(title => {
      if (!cancelled) setVideoTitle(title);
    });
    return () => { cancelled = true; };
  }, [url, isValid, videoId]);

  // ── Audio timeupdate → update current sentence display ───────────────────
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onTimeUpdate = () => {
      const seg = playingSegRef.current;
      if (seg < 0) return;
      const job = jobsRef.current.get(seg);
      if (!job?.sentences) return;
      const t   = audio.currentTime;
      const idx = job.sentences.findIndex(s => t >= s.audioStart && t < s.audioEnd);
      setCurrentSentenceIdx(idx);
      setCurrentSentence(idx >= 0 ? job.sentences[idx].arabicText : null);
    };
    audio.addEventListener('timeupdate', onTimeUpdate);
    return () => audio.removeEventListener('timeupdate', onTimeUpdate);
  }, []);

  const activeJob = activeSeg >= 0 ? jobs.get(activeSeg) : undefined;
  const activeBufferSys = BUFFER_SYSTEMS.find(s => s.id === bufferSystemId)!;

  // ── Playback rate ─────────────────────────────────────────────────────────
  const getEffectiveRate = useCallback((_job?: SegJob): number => {
    if (autoSpeedRef.current) return 1.0; // audio is pre-adjusted
    return manualSpeedRef.current;
  }, []);

  const syncJobs = useCallback(() => setJobs(new Map(jobsRef.current)), []);

  // ── Poll a single job ─────────────────────────────────────────────────────
  const pollJob = useCallback(async (seg: number, jobId: string) => {
    while (true) {
      await new Promise(r => setTimeout(r, POLL_MS));
      try {
        const s = await fetchStatus(jobId);
        jobsRef.current.set(seg, {
          jobId,
          status:           s.status,
          audioUrl:         s.audioUrl,
          progress:         s.progress,
          suggestedRate:    s.suggestedRate ?? null,
          audioDurationSec: s.audioDurationSec ?? null,
          sentences:        s.sentences ?? null,
        });
        syncJobs();
        if (seg === activeSegRef.current) setProcessingProgress(s.progress || '');
        if (s.status === 'completed' || s.status === 'failed') break;
      } catch { break; }
    }
  }, [syncJobs]);

  // ── Kick off a segment job ────────────────────────────────────────────────
  const startSegJob = useCallback(async (seg: number, force = false) => {
    const count = kickCountRef.current.get(seg) ?? 0;
    if (!force && count > 0) return;
    if (count >= MAX_RETRIES + 1) return;
    kickCountRef.current.set(seg, count + 1);
    lastRetryRef.current.set(seg, Date.now());
    jobsRef.current.set(seg, {
      jobId: '', status: 'processing', audioUrl: null,
      progress: '⏳ جاري التحضير...', suggestedRate: null, audioDurationSec: null, sentences: null,
    });
    syncJobs();
    try {
      const jobId = await postProcess(url, seg, selectedVoice, selectedEngine);
      const entry = jobsRef.current.get(seg);
      if (entry) { entry.jobId = jobId; jobsRef.current.set(seg, entry); }
      pollJob(seg, jobId);
    } catch {
      jobsRef.current.set(seg, {
        jobId: '', status: 'failed', audioUrl: null,
        progress: '❌ فشل الاتصال بالخادم', suggestedRate: null, audioDurationSec: null, sentences: null,
      });
      syncJobs();
    }
  }, [url, selectedVoice, selectedEngine, pollJob, syncJobs]);

  // ── Cancel any pending canplay listener ──────────────────────────────────
  const cancelPendingLoad = useCallback(() => {
    const audio = audioRef.current;
    if (audio && pendingCanplayRef.current) {
      audio.removeEventListener('canplay', pendingCanplayRef.current);
      pendingCanplayRef.current = null;
    }
  }, []);

  // ── Load & play audio for a segment ──────────────────────────────────────
  const loadAudioForSeg = useCallback((
    seg: number, job: SegJob, videoTime: number, seekSnap = false
  ) => {
    if (!audioRef.current || !job.audioUrl) return;
    const audio = audioRef.current;

    // Cancel any pending canplay listener from a previous load to prevent double-play
    cancelPendingLoad();

    const relTime = Math.max(0, videoTime - seg);
    playingSegRef.current = seg;

    const rate = getEffectiveRate(job);
    const audioOffset = getAudioOffsetForVideoTime(job.sentences, relTime, seekSnap);

    const onReady = () => {
      pendingCanplayRef.current = null;
      audio.playbackRate = rate;
      if (audioOffset > 0.05)
        audio.currentTime = Math.min(audioOffset, (audio.duration || 999) - 0.1);
      audio.play().catch(() => {});
    };
    pendingCanplayRef.current = onReady;
    audio.addEventListener('canplay', onReady, { once: true });
    audio.src = job.audioUrl;
    audio.load();
  }, [getEffectiveRate, cancelPendingLoad]);

  // ── Correct audio drift ────────────────────────────────────────────────────
  const correctDrift = useCallback((videoTime: number) => {
    // Phase 1: hard block for the first 700ms after a sentence nav jump
    if (Date.now() < jumpGraceRef.current) return;

    // Phase 2: block until the video actually arrives at the target sentence start.
    // YouTube always seeks to the nearest keyframe which may be BEFORE the target.
    // If we allow correction while video is still in the previous sentence range,
    // correctDrift will move audio BACK to the previous sentence → repetition bug.
    if (targetSentenceVideoTimeRef.current >= 0) {
      // Allow a small tolerance (0.3s) so we don't wait for exact position
      if (videoTime < targetSentenceVideoTimeRef.current - 0.3) return;
      // Video has arrived — clear the guard so normal drift correction resumes
      targetSentenceVideoTimeRef.current = -1;
    }

    const audio = audioRef.current;
    const seg   = playingSegRef.current;
    if (!audio || seg < 0 || !audio.src) return;

    const job = jobsRef.current.get(seg);
    const relTime           = Math.max(0, videoTime - seg);
    const expectedAudioTime = getAudioOffsetForVideoTime(job?.sentences, relTime, false);

    if (expectedAudioTime < 0 || expectedAudioTime > (audio.duration || 999)) return;

    if (Math.abs(audio.currentTime - expectedAudioTime) > SYNC_THRESHOLD) {
      audio.currentTime = expectedAudioTime;
    }
  }, []);

  // ── Jump to next / previous sentence ─────────────────────────────────────
  const jumpToSentence = useCallback((delta: 1 | -1) => {
    const yt  = ytRef.current;
    const seg = playingSegRef.current;
    if (!yt || seg < 0) return;

    const job = jobsRef.current.get(seg);
    if (!job?.sentences || job.sentences.length === 0) return;

    const sentences = job.sentences;
    const audio     = audioRef.current;

    // Use intended video time for rapid-click support (so multiple fast clicks stack correctly)
    const rawVideoTime = yt.getCurrentTime?.() ?? 0;
    const baseTime     = intendedVideoTimeRef.current > 0 ? intendedVideoTimeRef.current : rawVideoTime;
    const relVideoTime = Math.max(0, baseTime - seg);

    // Find current sentence by VIDEO position (not audio — more reliable for rapid clicks)
    let curIdx = sentences.findIndex(s => relVideoTime >= s.videoStart && relVideoTime < s.videoEnd);
    if (curIdx < 0) {
      for (let i = sentences.length - 1; i >= 0; i--) {
        if (relVideoTime >= sentences[i].videoStart) { curIdx = i; break; }
      }
    }
    // Edge: if we're before all sentences, treat as idx -1 so +1 → idx 0
    if (curIdx < 0 && delta === 1) curIdx = -1;
    if (curIdx < 0) return;

    const targetIdx = curIdx + delta;
    if (targetIdx < 0 || targetIdx >= sentences.length) return;

    const targetSentence   = sentences[targetIdx];
    const absoluteVideoTime = seg + targetSentence.videoStart;

    // ── 1. Move audio directly (don't wait for sync loop) ─────────────────
    if (audio) {
      cancelPendingLoad();
      audio.currentTime = Math.min(targetSentence.audioStart, (audio.duration || 999) - 0.05);
      audio.play().catch(() => {});
    }

    // ── 2. Suppress drift correction for 700ms (phase 1 grace) ───────────
    jumpGraceRef.current = Date.now() + 700;

    // ── 3. Phase 2: block correctDrift until video actually reaches target ─
    // YouTube snaps to keyframe which may be BEFORE absoluteVideoTime.
    // correctDrift would then map that earlier video position back to the
    // PREVIOUS sentence's audio position, causing repetition.
    // We clear this guard in correctDrift once videoTime >= absoluteVideoTime - 0.3.
    targetSentenceVideoTimeRef.current = absoluteVideoTime;
    // Safety cleanup in case video never reaches target (e.g. user pauses)
    setTimeout(() => { targetSentenceVideoTimeRef.current = -1; }, 4000);

    // ── 4. Remember intended target for rapid-click stacking ───────────────
    intendedVideoTimeRef.current = absoluteVideoTime;
    setTimeout(() => { intendedVideoTimeRef.current = -1; }, 800);

    // ── 5. Tell sync loop this is a sentence-nav seek (audio already handled)
    isSentenceNavRef.current = true;
    // Safety reset: if the jump is < SEEK_JUMP_THRESH the sync loop won't detect
    // a seek and isSentenceNavRef would stay true forever — reset it after grace period.
    setTimeout(() => { isSentenceNavRef.current = false; }, 900);

    // ── 6. Seek the YouTube video ──────────────────────────────────────────
    yt.seekTo(absoluteVideoTime, true);
  }, [cancelPendingLoad]);

  // ── YouTube event handlers ─────────────────────────────────────────────────
  const handleYtReady = (e: any) => {
    ytRef.current = e.target;
    setYtReady(true);
    const dur = e.target.getDuration();
    if (dur > 0) setDuration(dur);
  };

  const handleYtStateChange = useCallback((e: any) => {
    const YT = (window as any).YT;
    if (!YT) return;
    if (e.data === YT.PlayerState.ENDED) {
      if (audioRef.current) audioRef.current.pause();
    } else if (e.data === YT.PlayerState.PAUSED) {
      if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
    } else if (e.data === YT.PlayerState.PLAYING) {
      const a = audioRef.current;
      if (a?.src && a.paused && !a.ended) a.play().catch(() => {});
    }
  }, []);

  // ── Sync loop (250ms) ──────────────────────────────────────────────────────
  const startSyncLoop = useCallback(() => {
    if (syncLoopRef.current) clearInterval(syncLoopRef.current);
    syncLoopRef.current = setInterval(() => {
      const yt = ytRef.current;
      if (!yt) return;
      const videoTime = yt.getCurrentTime?.() ?? 0;
      const prev      = lastVideoTimeRef.current;

      if (prev >= 0 && Math.abs(videoTime - prev) > SEEK_JUMP_THRESH) {
        // Seek detected

        const step   = stepRef.current;
        const newSeg = getSegStart(videoTime, step);
        const job    = jobsRef.current.get(newSeg);
        activeSegRef.current = newSeg;
        setActiveSeg(newSeg);

        if (job?.status === 'completed' && job.audioUrl) {
          const audio = audioRef.current;
          if (audio) {
            const wasSentenceNav = isSentenceNavRef.current;
            isSentenceNavRef.current = false;

            // Mark this seg as handled by sync loop so runLoop won't double-load it
            seekHandledSegRef.current = newSeg;

            if (wasSentenceNav) {
              // jumpToSentence already positioned audio correctly — don't override it.
              // Just ensure it's playing if it got paused.
              if (audio.paused && !audio.ended) audio.play().catch(() => {});
            } else if (playingSegRef.current === newSeg) {
              // Regular seek — same segment: cancel pending load and snap audio to video position
              cancelPendingLoad();
              const relTime = Math.max(0, videoTime - newSeg);
              const offset  = getAudioOffsetForVideoTime(job.sentences, relTime, false);
              audio.currentTime = Math.min(offset, (audio.duration || 999) - 0.1);
              audio.play().catch(() => {});
            } else {
              // Regular seek — different segment: load new audio
              loadAudioForSeg(newSeg, job, videoTime, false);
            }
          }
        } else {
          // No audio ready — pause and let runLoop handle it when job completes
          cancelPendingLoad();
          if (audioRef.current) audioRef.current.pause();
        }
      } else {
        correctDrift(videoTime);
      }

      lastVideoTimeRef.current = videoTime;
    }, 250);
  }, [correctDrift, loadAudioForSeg, getEffectiveRate]);

  const stopSyncLoop = useCallback(() => {
    if (syncLoopRef.current) { clearInterval(syncLoopRef.current); syncLoopRef.current = null; }
  }, []);

  // ── Main translation loop ──────────────────────────────────────────────────
  const startTranslation = useCallback(async () => {
    if (!ytRef.current || !isValid || !selectedVoice) return;

    stopRequestedRef.current = false;
    waitingRef.current       = false;
    lastVideoTimeRef.current = -1;
    playingSegRef.current    = -1;
    jobsRef.current.clear();
    kickCountRef.current.clear();
    lastRetryRef.current.clear();
    syncJobs();

    setIsRunning(true);
    setHasStarted(true);
    setIsWaitingForProcess(false);
    setCurrentSentence(null);

    const dur  = ytRef.current.getDuration() || duration;
    const step = stepRef.current;

    startSyncLoop();

    const runLoop = async () => {
      while (!stopRequestedRef.current) {
        const videoTime = ytRef.current?.getCurrentTime() ?? 0;
        const seg       = getSegStart(videoTime, step);

        if (seg !== activeSegRef.current) {
          activeSegRef.current = seg;
          setActiveSeg(seg);
          setProcessingProgress('');
        }

        const currentJob = jobsRef.current.get(seg);
        if (!currentJob) {
          startSegJob(seg);
        } else if (currentJob.status === 'failed') {
          const count     = kickCountRef.current.get(seg) ?? 0;
          const lastRetry = lastRetryRef.current.get(seg) ?? 0;
          if (count <= MAX_RETRIES && Date.now() - lastRetry > 5000) startSegJob(seg, true);
        }

        // Pre-fetch next buffers immediately once current segment completes — no time gating
        if (currentJob?.status === 'completed') {
          const nextSeg = seg + step;
          if (nextSeg < dur && !kickCountRef.current.has(nextSeg)) startSegJob(nextSeg);
          const nextNextSeg = seg + step * 2;
          if (nextNextSeg < dur && !kickCountRef.current.has(nextNextSeg)) startSegJob(nextNextSeg);
        }

        const freshJob = jobsRef.current.get(seg);

        if (!freshJob || freshJob.status === 'processing') {
          if (!waitingRef.current) {
            waitingRef.current = true;
            setIsWaitingForProcess(true);
            ytRef.current?.pauseVideo();
            if (audioRef.current) audioRef.current.pause();
          }
          if (freshJob?.progress) setProcessingProgress(freshJob.progress);

        } else if (freshJob.status === 'completed') {
          if (waitingRef.current) {
            waitingRef.current = false;
            setIsWaitingForProcess(false);
            ytRef.current?.playVideo();
          }
          // Only load audio if the sync loop didn't already handle it for this seg
          if (playingSegRef.current !== seg && freshJob.audioUrl &&
              seekHandledSegRef.current !== seg) {
            loadAudioForSeg(seg, freshJob, videoTime);
          }
          // Reset the seek-handled guard once we've confirmed the seg is playing
          if (playingSegRef.current === seg) seekHandledSegRef.current = -1;

        } else if (freshJob.status === 'failed') {
          if (waitingRef.current && (kickCountRef.current.get(seg) ?? 0) > MAX_RETRIES) {
            waitingRef.current = false;
            setIsWaitingForProcess(false);
            ytRef.current?.playVideo();
          }
        }

        await new Promise(r => setTimeout(r, 250));
      }

      stopSyncLoop();
      setIsRunning(false);
      setIsWaitingForProcess(false);
      waitingRef.current = false;
      setCurrentSentence(null);
    };

    runLoop();
  }, [isValid, selectedVoice, selectedEngine, url, duration, syncJobs, startSegJob, loadAudioForSeg, startSyncLoop, stopSyncLoop]);

  const stopTranslation = useCallback(() => {
    stopRequestedRef.current = true;
    waitingRef.current       = false;
    stopSyncLoop();
    setIsRunning(false);
    setIsWaitingForProcess(false);
    setCurrentSentence(null);
    if (ytRef.current) ytRef.current.pauseVideo();
    if (audioRef.current) audioRef.current.pause();
    activeSegRef.current  = -1;
    playingSegRef.current = -1;
    setActiveSeg(-1);
  }, [stopSyncLoop]);

  useEffect(() => () => stopSyncLoop(), [stopSyncLoop]);

  const handleSaveCookies = async () => {
    if (!cookieText.trim()) return;
    setCookiesSaving(true);
    const result = await postCookies(cookieText.trim());
    setCookiesSaving(false);
    if (result.success) {
      toast({ title: result.message });
      setHasCookies(true); setCookieText('');
    } else {
      toast({ title: 'خطأ', description: result.message, variant: 'destructive' });
    }
  };

  const handleDeleteCookies = async () => {
    await deleteCookiesReq();
    setHasCookies(false);
    toast({ title: 'تم حذف الكوكيز' });
  };

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-4 md:p-6 flex flex-col items-center" dir="rtl">
      <div className="w-full max-w-2xl space-y-4">

        {/* Header */}
        <div className="text-center pt-4 pb-2">
          <div className="flex items-center justify-center gap-2 mb-1">
            <Youtube className="w-6 h-6 text-red-500" />
            <h1 className="text-2xl font-bold text-white">مترجم الفيديو</h1>
          </div>
          <p className="text-slate-400 text-sm">ترجمة فورية لمقاطع يوتيوب إلى العربية</p>
        </div>

        {/* Settings Card */}
        <Card className="bg-slate-900/50 border-slate-800/60 p-4 space-y-4">

          {/* URL */}
          <div className="space-y-1.5">
            <label className="text-xs text-slate-400 font-medium">رابط يوتيوب</label>
            <Input
              placeholder="https://youtube.com/watch?v=..."
              value={url}
              onChange={e => setUrl(e.target.value)}
              className="bg-slate-800 border-slate-700 text-slate-100 placeholder:text-slate-500 text-left"
              dir="ltr"
            />
            {/* Video title */}
            <AnimatePresence>
              {videoTitle && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  className="flex items-start gap-2 bg-slate-800/50 rounded-lg px-3 py-2 border border-slate-700/40"
                >
                  <Youtube className="w-3.5 h-3.5 text-red-400 mt-0.5 shrink-0" />
                  <span className="text-xs text-slate-300 leading-relaxed line-clamp-2">{videoTitle}</span>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Transcription info (Whisper only) */}
          <div className="flex items-center gap-2 bg-slate-800/40 rounded-lg px-3 py-2 border border-slate-700/30">
            <span className="text-base">🎙️</span>
            <div>
              <p className="text-xs font-medium text-slate-300">Whisper المحلي</p>
              <p className="text-[11px] text-slate-500">يُنزّل الصوت → VAD → Whisper → جملة بجملة مع ضبط التوقيت</p>
            </div>
            <span className="mr-auto text-[10px] bg-emerald-500/20 text-emerald-400 px-2 py-0.5 rounded-full shrink-0">مجاني</span>
          </div>

          {/* Buffer System */}
          <div className="space-y-1.5">
            <label className="text-xs text-slate-400 font-medium flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5" />
              نظام Buffer المتداخل
            </label>
            <div className="grid grid-cols-4 gap-1.5">
              {BUFFER_SYSTEMS.map(sys => (
                <button
                  key={sys.id}
                  onClick={() => { setBufferSystemId(sys.id as BufferSystemId); stepRef.current = sys.step; }}
                  disabled={isRunning}
                  className={`p-2 rounded-lg border text-center transition-all ${
                    bufferSystemId === sys.id
                      ? 'border-violet-500 bg-violet-500/10 text-violet-200'
                      : 'border-slate-700 bg-slate-800/50 text-slate-400 hover:border-slate-600'
                  } ${isRunning ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  <div className="font-bold text-xs">{sys.label}</div>
                  <div className="text-[10px] opacity-60 mt-0.5">كل {sys.step}ث</div>
                  <div className="text-[9px] opacity-40 mt-0.5">تداخل {sys.overlap}ث</div>
                </button>
              ))}
            </div>
            <div className="text-[10px] text-slate-600 px-1">{activeBufferSys.desc}</div>
          </div>

          {/* Translation Engine */}
          <div className="space-y-1.5">
            <label className="text-xs text-slate-400 font-medium flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5" />
              محرك الترجمة
            </label>
            <div className="grid grid-cols-3 gap-2">
              {TRANSLATION_ENGINES.map(engine => (
                <button
                  key={engine.value}
                  onClick={() => setSelectedEngine(engine.value)}
                  className={`relative p-2.5 rounded-lg border text-right transition-all ${
                    selectedEngine === engine.value
                      ? 'border-violet-500 bg-violet-500/10 text-violet-200'
                      : 'border-slate-700 bg-slate-800/50 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  {engine.free && (
                    <span className="absolute top-1.5 left-1.5 text-[9px] bg-emerald-500/20 text-emerald-400 px-1 py-0.5 rounded-full">مجاني</span>
                  )}
                  <div className="font-semibold text-xs mb-0.5">{engine.label}</div>
                  <div className="text-[10px] opacity-60">{engine.description}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Voice */}
          <div className="space-y-1.5">
            <label className="text-xs text-slate-400 font-medium">الصوت العربي</label>
            <Select value={selectedVoice} onValueChange={setSelectedVoice}>
              <SelectTrigger className="bg-slate-800 border-slate-700 text-slate-100">
                <SelectValue placeholder="اختر الصوت..." />
              </SelectTrigger>
              <SelectContent className="bg-slate-800 border-slate-700">
                {modelsData?.voices?.map(v => (
                  <SelectItem key={v.id} value={v.id} className="text-slate-100 focus:bg-slate-700">
                    {v.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Speed Controls */}
          <div className="space-y-2">
            <label className="text-xs text-slate-400 font-medium flex items-center gap-1.5">
              <Gauge className="w-3.5 h-3.5" />
              سرعة الصوت
            </label>

            <div className="flex items-center justify-between bg-slate-800/40 rounded-lg px-3 py-2 border border-slate-700/50">
              <div className="flex items-center gap-2">
                <Zap className="w-3.5 h-3.5 text-amber-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">سرعة تلقائية</div>
                  <div className="text-[10px] text-slate-500">الصوت مضبوط مسبقاً جملة بجملة عبر atempo</div>
                </div>
              </div>
              <Switch
                checked={autoSpeed}
                onCheckedChange={setAutoSpeed}
                disabled={isRunning}
              />
            </div>

            <div className={`space-y-1.5 transition-opacity ${autoSpeed ? 'opacity-40 pointer-events-none' : ''}`}>
              <div className="flex items-center justify-between px-1">
                <span className="text-[10px] text-slate-500">سرعة يدوية</span>
                <span className="text-violet-400 font-mono text-xs bg-violet-900/30 px-2 py-0.5 rounded-full">
                  {manualSpeed.toFixed(1)}x
                </span>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-[10px] text-slate-500 font-mono shrink-0">0.8x</span>
                <Slider
                  value={[manualSpeed]} min={0.8} max={2.0} step={0.1}
                  onValueChange={([v]) => setManualSpeed(Math.round(v * 10) / 10)}
                  className="flex-1"
                />
                <span className="text-[10px] text-slate-500 font-mono shrink-0">2.0x</span>
              </div>
            </div>
          </div>
        </Card>

        {/* YouTube Player */}
        {isValid && (
          <Card className="bg-slate-900/50 border-slate-800/60 overflow-hidden">
            <div className="relative w-full" style={{ paddingBottom: '56.25%' }}>
              <div className="absolute inset-0">
                <YouTube
                  videoId={videoId!}
                  onReady={handleYtReady}
                  onStateChange={handleYtStateChange}
                  opts={{
                    width: '100%',
                    height: '100%',
                    playerVars: { autoplay: 0, controls: 1, rel: 0, playsinline: 1, fs: 0, disablekb: 1 },
                  }}
                  className="w-full h-full"
                />
              </div>

              {/* Waiting overlay */}
              <AnimatePresence>
                {isWaitingForProcess && (
                  <motion.div
                    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                    className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 backdrop-blur-sm z-10"
                  >
                    <div className="flex flex-col items-center gap-3 text-center px-6">
                      <div className="relative">
                        <div className="w-14 h-14 rounded-full border-4 border-violet-500/30 border-t-violet-500 animate-spin" />
                        <Volume2 className="w-5 h-5 text-violet-400 absolute inset-0 m-auto" />
                      </div>
                      <div>
                        <p className="text-white font-semibold text-base">جاري معالجة الفيديو</p>
                        <p className="text-slate-300 text-sm mt-1">{processingProgress || 'يتم تحضير الترجمة العربية...'}</p>
                        <p className="text-slate-500 text-xs mt-1">سيبدأ الفيديو تلقائياً بعد الانتهاء</p>
                      </div>
                      <div className="flex gap-1.5">
                        {[0, 1, 2].map(i => (
                          <motion.div key={i} className="w-2 h-2 rounded-full bg-violet-500"
                            animate={{ scale: [1, 1.5, 1], opacity: [0.5, 1, 0.5] }}
                            transition={{ duration: 1.2, repeat: Infinity, delay: i * 0.2 }} />
                        ))}
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

            </div>
          </Card>
        )}

        <audio ref={audioRef} className="hidden" />

        {/* Current Sentence Display */}
        <AnimatePresence>
          {isRunning && (
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
            >
              <Card className="bg-slate-900/60 border-slate-700/60 p-4">
                <div className="flex items-start gap-3">
                  <div className="shrink-0 mt-0.5">
                    <div className="w-7 h-7 rounded-full bg-violet-500/20 border border-violet-500/40 flex items-center justify-center">
                      <BookOpen className="w-3.5 h-3.5 text-violet-400" />
                    </div>
                  </div>
                  <div className="flex-1 min-h-[2.5rem] flex items-center">
                    <AnimatePresence mode="wait">
                      {currentSentence ? (
                        <motion.p
                          key={currentSentence}
                          initial={{ opacity: 0, y: 4 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -4 }}
                          transition={{ duration: 0.2 }}
                          className="text-white text-base leading-relaxed font-medium text-right w-full"
                        >
                          {currentSentence}
                        </motion.p>
                      ) : (
                        <motion.p
                          key="waiting"
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          className="text-slate-500 text-sm text-right w-full"
                        >
                          {isWaitingForProcess ? processingProgress || 'جاري التحضير...' : 'في انتظار بدء الكلام...'}
                        </motion.p>
                      )}
                    </AnimatePresence>
                  </div>
                </div>

                {/* Sentence navigation buttons */}
                {currentSentenceIdx >= 0 && (
                  <div className="flex items-center justify-between mt-3 pt-3 border-t border-slate-700/50">
                    <button
                      onClick={() => jumpToSentence(-1)}
                      className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-violet-300 transition-colors disabled:opacity-30 disabled:cursor-not-allowed px-2 py-1 rounded-md hover:bg-slate-800/60"
                    >
                      <SkipBack className="w-3.5 h-3.5" />
                      الجملة السابقة
                    </button>
                    <span className="text-xs text-slate-600">
                      {currentSentenceIdx + 1} / {jobs.get(playingSegRef.current)?.sentences?.length ?? '?'}
                    </span>
                    <button
                      onClick={() => jumpToSentence(1)}
                      className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-violet-300 transition-colors disabled:opacity-30 disabled:cursor-not-allowed px-2 py-1 rounded-md hover:bg-slate-800/60"
                    >
                      الجملة التالية
                      <SkipForward className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </Card>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Control Button */}
        {isValid && ytReady && (
          <div className="flex gap-3">
            {!isRunning ? (
              <Button
                onClick={startTranslation}
                disabled={!selectedVoice}
                className="flex-1 bg-violet-600 hover:bg-violet-500 text-white gap-2 h-11"
              >
                <Play className="w-4 h-4" />
                شغّل مع الترجمة العربية
                <span className="text-xs opacity-60">
                  (🎙️ Whisper + {TRANSLATION_ENGINES.find(e => e.value === selectedEngine)?.label})
                </span>
              </Button>
            ) : (
              <Button onClick={stopTranslation} variant="destructive" className="flex-1 gap-2 h-11">
                <Square className="w-4 h-4" />
                إيقاف الترجمة
              </Button>
            )}
          </div>
        )}

        {/* Pipeline Bar */}
        {hasStarted && activeSeg >= 0 && (
          <PipelineBar
            isVisible={isRunning}
            progressText={processingProgress}
            segmentLabel={activeJob ? segLabel(activeSeg) : ''}
            done={activeJob?.status === 'completed'}
          />
        )}

        {/* Buffer segments status */}
        {hasStarted && jobs.size > 0 && (
          <div className="space-y-1.5">
            <p className="text-xs text-slate-500 font-medium">حالة Buffers</p>
            <div className="flex flex-wrap gap-1.5">
              {[...jobs.entries()].sort((a, b) => a[0] - b[0]).map(([seg, job], idx) => {
                const bufLabel = idx === 0 ? 'A' : idx === 1 ? 'B' : idx === 2 ? 'C' : `${idx + 1}`;
                const sentCount = job.sentences?.length ?? null;
                return (
                  <div
                    key={seg}
                    className={`flex items-center gap-1 px-2 py-1 rounded-md text-xs transition-all ${
                      activeSeg === seg
                        ? 'bg-violet-500/20 border border-violet-500/40 text-violet-300'
                        : job.status === 'completed'
                        ? 'bg-emerald-500/10 border border-emerald-500/20 text-emerald-400'
                        : job.status === 'failed'
                        ? 'bg-red-500/10 border border-red-500/20 text-red-400'
                        : 'bg-slate-800 border border-slate-700 text-slate-400'
                    }`}
                  >
                    {job.status === 'completed' ? <CheckCircle2 className="w-3 h-3" /> :
                     job.status === 'processing' ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
                    <span className="font-bold text-[10px] opacity-60">Buffer {bufLabel}</span>
                    <span>{segLabel(seg)}</span>
                    {sentCount !== null && (
                      <span className="text-[9px] opacity-50">{sentCount} جملة</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Cookies */}
        <div className="border border-slate-800 rounded-xl overflow-hidden">
          <button
            onClick={() => setShowCookies(v => !v)}
            className="w-full flex items-center justify-between px-4 py-3 text-sm text-slate-400 hover:text-slate-300 hover:bg-slate-800/30 transition-colors"
          >
            <div className="flex items-center gap-2">
              <Cookie className="w-4 h-4" />
              <span>كوكيز يوتيوب</span>
              {hasCookies && (
                <span className="text-[10px] bg-emerald-500/20 text-emerald-400 px-1.5 py-0.5 rounded-full">
                  محفوظة ✓
                </span>
              )}
            </div>
            {showCookies ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {showCookies && (
            <div className="px-4 pb-4 space-y-3 border-t border-slate-800">
              <p className="text-xs text-slate-500 mt-3">
                إذا طلب يوتيوب تسجيل الدخول، أضف كوكيز المتصفح هنا (Netscape format).
              </p>
              {hasCookies ? (
                <div className="flex items-center justify-between bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-3 py-2">
                  <span className="text-xs text-emerald-400">✅ كوكيز محفوظة وجاهزة</span>
                  <Button
                    size="sm" variant="ghost"
                    onClick={handleDeleteCookies}
                    className="text-red-400 hover:text-red-300 hover:bg-red-500/10 h-7 gap-1"
                  >
                    <Trash2 className="w-3 h-3" />
                    حذف
                  </Button>
                </div>
              ) : (
                <div className="space-y-2">
                  <Textarea
                    value={cookieText}
                    onChange={e => setCookieText(e.target.value)}
                    placeholder="# Netscape HTTP Cookie File&#10;.youtube.com  TRUE  /  ..."
                    className="bg-slate-800 border-slate-700 text-slate-100 placeholder:text-slate-600 font-mono text-xs h-24 resize-none"
                    dir="ltr"
                  />
                  <Button
                    onClick={handleSaveCookies}
                    disabled={cookiesSaving || !cookieText.trim()}
                    size="sm"
                    className="w-full bg-violet-600 hover:bg-violet-500"
                  >
                    {cookiesSaving ? <Loader2 className="w-3 h-3 animate-spin ml-1" /> : null}
                    حفظ الكوكيز
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
