#!/usr/bin/env python3
"""Return word start times as JSON for caption/TTS sync.

Usage: word-timings.py <voice> <rate> < text

The output is {"rate": 22050, "totalMs": 2530, "starts": [0, 338, ...]}.

Timing is estimated from word length and punctuation pauses. The caller
scales the starts to the real WAV duration, so no speech engine is needed
here (eSpeak has been removed from the app).
"""

import json
import re
import sys

RATE = 22050


def main():
    voice = sys.argv[1] if len(sys.argv) > 1 else "en"
    try:
        rate = int(sys.argv[2]) if len(sys.argv) > 2 else 165
    except ValueError:
        rate = 165
    text = sys.stdin.read()

    words = re.findall(r"[^\s]+", text)
    starts = []
    total = 0
    # Rough speaking pace: characters per second tuned to the requested rate.
    chars_per_second = max(6.0, rate / 12.0)
    for word in words:
        starts.append(int(total * 1000))
        cleaned = re.sub(r"[^\w']", "", word)
        weight = max(1, len(cleaned)) / chars_per_second
        # Commas and full stops add a short pause; question marks keep going.
        if re.search(r"[,.;:]$", word):
            weight += 0.18
        total += weight + 0.06
    print(
        json.dumps(
            {
                "rate": RATE,
                "totalMs": int(total * 1000),
                "starts": starts,
                "voice": voice,
            }
        )
    )


if __name__ == "__main__":
    main()
