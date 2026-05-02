import { motion, AnimatePresence } from "framer-motion";

interface Stage {
  label: string;
  icon: string;
}

const STAGES: Stage[] = [
  { label: "تنزيل", icon: "⬇️" },
  { label: "تحويل الصوت", icon: "🎙️" },
  { label: "ترجمة الجمل", icon: "📝" },
  { label: "توليد الصوت", icon: "🔊" },
  { label: "مزامنة", icon: "⚡" },
  { label: "اكتمل", icon: "✅" },
];

function inferStageIndex(progress: string, status: string): number {
  if (status === "completed") return STAGES.length - 1;
  if (status === "failed") return -1;
  if (progress.includes("تنزيل")) return 0;
  if (progress.includes("Whisper") || progress.includes("تحويل") || progress.includes("VAD") || progress.includes("تفريغ")) return 1;
  if (progress.includes("جملة") || progress.includes("ترجمة")) return 2;
  if (progress.includes("توليد") || progress.includes("TTS")) return 3;
  if (progress.includes("تجميع") || progress.includes("مزامنة")) return 4;
  return 0;
}

interface PipelineBarProps {
  status: string;
  progress: string;
  className?: string;
}

export function PipelineBar({ status, progress, className = "" }: PipelineBarProps) {
  const currentStage = inferStageIndex(progress, status);
  const isFailed = status === "failed";

  return (
    <div className={`w-full ${className}`}>
      <div className="flex items-center gap-1 overflow-x-auto pb-1 no-scrollbar">
        {STAGES.map((stage, idx) => {
          const done = currentStage >= idx && !isFailed;
          const active = currentStage === idx && !isFailed && status !== "completed";
          const failed = isFailed && idx === currentStage;

          return (
            <div key={idx} className="flex items-center gap-1 flex-shrink-0">
              <div
                className={`flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium transition-all duration-300 ${
                  failed
                    ? "bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400"
                    : done
                    ? "bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400"
                    : active
                    ? "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 shadow-sm"
                    : "bg-zinc-100 dark:bg-zinc-800 text-zinc-400 dark:text-zinc-500"
                }`}
              >
                <span>{stage.icon}</span>
                <span className="hidden sm:inline">{stage.label}</span>
                {active && (
                  <motion.span
                    className="inline-block w-1.5 h-1.5 rounded-full bg-blue-500"
                    animate={{ opacity: [1, 0.2, 1] }}
                    transition={{ repeat: Infinity, duration: 0.9 }}
                  />
                )}
              </div>
              {idx < STAGES.length - 1 && (
                <div
                  className={`h-px w-4 flex-shrink-0 ${
                    currentStage > idx && !isFailed
                      ? "bg-green-400"
                      : "bg-zinc-200 dark:bg-zinc-700"
                  }`}
                />
              )}
            </div>
          );
        })}
      </div>

      <AnimatePresence mode="wait">
        {progress && (
          <motion.p
            key={progress}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className={`mt-1 text-xs truncate ${
              isFailed
                ? "text-red-500"
                : status === "completed"
                ? "text-green-600 dark:text-green-400"
                : "text-zinc-500 dark:text-zinc-400"
            }`}
          >
            {progress}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  );
}
