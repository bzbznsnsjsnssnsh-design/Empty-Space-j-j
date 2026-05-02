#!/usr/bin/env python3
"""
Advanced audio transcription pipeline:
  Audio Input -> VAD -> faster-whisper -> Post-processing -> Output

Usage:
  python3 whisper_local.py <audio_file> [model_size]          # plain text output
  python3 whisper_local.py <audio_file> [model_size] --json   # JSON [{start,end,text}]

Exit codes: 0=ok, 2=no speech
"""
import sys
import os
import re
import json
import warnings
warnings.filterwarnings("ignore")


FILLER_WORDS = {
    "uh", "um", "hmm", "hm", "ugh", "uhh", "umm", "ah", "ahh", "er", "err",
}


def post_process(text: str) -> str:
    words = text.split()
    cleaned = []
    for w in words:
        stripped = w.strip(".,!?;:-").lower()
        if stripped not in FILLER_WORDS:
            cleaned.append(w)
    result = " ".join(cleaned)
    result = re.sub(r"\[.*?\]", "", result)
    result = re.sub(r"\(.*?\)", "", result)
    result = re.sub(r"\s+", " ", result)
    return result.strip()


def transcribe(audio_path: str, model_size: str = "tiny", return_json: bool = False):
    from faster_whisper import WhisperModel

    file_size = os.path.getsize(audio_path)
    print(f"[pipeline] start model={model_size} size={file_size}B", file=sys.stderr)

    model = WhisperModel(
        model_size,
        device="cpu",
        compute_type="int8",
        download_root=os.path.expanduser("~/.cache/whisper"),
    )

    print("[pipeline] model loaded — VAD + transcribing...", file=sys.stderr)

    segments, info = model.transcribe(
        audio_path,
        beam_size=5,
        language="en",
        condition_on_previous_text=True,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={
            "min_silence_duration_ms": 250,
            "speech_pad_ms": 150,
            "threshold": 0.38,
        },
    )

    print(
        f"[pipeline] lang={info.language} prob={info.language_probability:.2f}",
        file=sys.stderr,
    )

    sentences = []
    all_texts = []
    total_words = 0

    for seg in segments:
        raw = seg.text.strip()
        if not raw:
            continue

        cleaned = post_process(raw)
        if not cleaned:
            continue

        word_count = len(seg.words) if seg.words else 0
        total_words += word_count
        print(
            f"[pipeline] [{seg.start:.1f}-{seg.end:.1f}] words={word_count} | {cleaned[:60]}",
            file=sys.stderr,
        )

        sentences.append({
            "start": round(seg.start, 3),
            "end": round(seg.end, 3),
            "text": cleaned,
        })
        all_texts.append(cleaned)

    print(
        f"[pipeline] done segs={len(sentences)} words={total_words}",
        file=sys.stderr,
    )

    if return_json:
        return sentences

    result = " ".join(all_texts)
    result = re.sub(r"\s+", " ", result).strip()
    return result


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: whisper_local.py <audio_file> [model_size] [--json]", file=sys.stderr)
        sys.exit(1)

    audio_file = sys.argv[1]
    model_size = "tiny"
    use_json = False

    for arg in sys.argv[2:]:
        if arg == "--json":
            use_json = True
        elif not arg.startswith("-"):
            model_size = arg

    if not os.path.exists(audio_file):
        print(f"File not found: {audio_file}", file=sys.stderr)
        sys.exit(1)

    result = transcribe(audio_file, model_size, return_json=use_json)

    if use_json:
        if result:
            print(json.dumps(result, ensure_ascii=False), end="")
        else:
            print("[]", end="")
            sys.exit(2)
    else:
        if result:
            print(result, end="")
        else:
            print("[no speech detected]", end="")
            sys.exit(2)
