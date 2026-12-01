"""Generate 8 kHz mono telephone fixtures using fictional contacts."""
import argparse
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory


# Each contact case lists its reference name, callback, eSpeak voice and speed.
CONTACTS = [
    ('combined_01', 'Alex Rivera', '2135550106', 'en-us+f3', 152, False,
     'My name is Alex Rivera. My callback number is two one three, five five five, zero one zero six.'),
    ('combined_02', 'Priya Nair', '4155550117', 'en-us+m3', 164, True,
     'This is Priya Nair, and you can reach me at four one five, five five five, oh one one seven.'),
    ('combined_03', "Sean O'Neill", '2065550124', 'en-gb+f2', 151, True,
     "My name is Sean O'Neill. Please call me on two oh six, five five five, oh one two four."),
    ('combined_04', 'Maya Chen', '6175550132', 'en-gb-scotland+m3', 151, True,
     "It's Maya Chen, and the number is six one seven, five five five, zero one three two."),
    ('combined_05', 'Marisol Vega', '3125550149', 'en-us+f2', 172, False,
     "Hi, I'm Marisol Vega. Call me back at three one two, five five five, zero one four nine."),
    ('combined_06', 'Leila Haddad', '5125550153', 'en-gb-x-rp+f3', 147, True,
     "I'm Leila Haddad. My number is five one two, five five five, zero one five three."),
    ('name_01', 'Jared Brooks', None, 'en-us+m2', 162, False,
     'My name is Jared Brooks.'),
    ('name_02', 'Ada Okafor', None, 'en-gb+f1', 151, False,
     'This is Ada Okafor.'),
    ('name_03', 'Zoey Patel', None, 'en-us+f3', 150, True,
     'No, my name is Zoey Patel.'),
    ('digits_01', None, '7735550168', 'en-us+m4', 171, False,
     'My phone number is seven seven three, five five five, zero one six eight.'),
    ('digits_02', None, '3055550170', 'en-gb+f3', 150, True,
     'three oh five, five five five, zero one seven zero.'),
    ('digits_03', None, '3035550185', 'en-us+f4', 164, True,
     'Actually, use three oh three, five five five, oh one eight five.'),
]

# The second name is a deliberately wrong prompt for the context-bias test.
SPELLINGS = [
    ('spell_01', 'Zoey Patel', 'Zoey', 'Zoe', 0,
     'No, it is Zoey Patel. My first name is spelled, Z, O, E, Y.'),
    ('spell_02', None, 'Haddad', 'Hadad', 1,
     'Last name Haddad. Let me spell it. H, A, D, D, A, D.'),
    ('spell_03', 'Jared Brooks', 'Jared', 'Garrett', 2,
     'It is Jared Brooks. First name spelled J, A, R, E, D.'),
    ('spell_04', 'Ada Okafor', 'Okafor', 'Okafa', 3,
     "Actually it's Ada Okafor. Last name, O, K, A, F, O, R."),
    ('spell_05', None, 'Sean', 'Shawn', 4,
     'No, the name is Sean. S as in Sierra, E as in Echo, A as in Alpha, N as in November.'),
    ('spell_06', None, 'Leila', 'Layla', 5,
     'Leila is spelled L as in Lima, E as in Echo, I as in India, L as in Lima, A as in Alpha.'),
    ('spell_07', None, 'Zoey', 'Zoe', 0,
     'No. My first name is spelled Z, O, E, Y.'),
    ('spell_08', None, 'Nguyen', 'Wynn', 1,
     'My last name is spelled N, G, U, Y, E, N.'),
    ('spell_09', None, 'Ana', 'Anna', 2,
     'My name is spelled A as in apple, N as in November, A as in Adam.'),
]

KOKORO_VOICES = (
    ("af_heart", "en-us"),
    ("am_michael", "en-us"),
    ("bf_emma", "en-gb"),
    ("bm_george", "en-gb"),
)


def kokoro_model(directory):
    from kokoro_onnx import Kokoro
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(
        str(directory / "model.onnx"),
        sess_options=options,
        providers=["CPUExecutionProvider"],
    )
    return Kokoro.from_session(session, str(directory / "voices.bin"))


def synthesize(phrase, voice, rate, index, path, kokoro):
    if kokoro is None:
        subprocess.run(["espeak-ng", "-v", voice, "-s", str(rate), "-w", str(path), phrase], check=True)
        return
    import soundfile

    voice, language = KOKORO_VOICES[index % len(KOKORO_VOICES)]
    samples, sample_rate = kokoro.create(phrase, voice=voice, lang=language)
    soundfile.write(path, samples, sample_rate)


def telephone_wav(source, destination, noise_seed=None, noise_level=None):
    ffmpeg = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", str(source)]
    if noise_seed is not None:
        ffmpeg += [
            "-f", "lavfi", "-i", f"anoisesrc=color=pink:amplitude={noise_level}:seed={noise_seed}",
            "-filter_complex",
            "[0:a]lowpass=f=3400,highpass=f=260[call];[call][1:a]amix=inputs=2:duration=first:normalize=0",
        ]
    subprocess.run([*ffmpeg, "-ar", "8000", "-ac", "1", "-c:a", "pcm_s16le", str(destination)], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--suite", choices=["espeak", "kokoro", "spelling"], default="espeak")
    parser.add_argument("--kokoro-model", type=Path, help="Directory containing model.onnx and voices.bin")
    args = parser.parse_args()
    if args.suite != "espeak" and args.kokoro_model is None:
        parser.error("--kokoro-model is required for Kokoro and spelling fixtures")
    kokoro = kokoro_model(args.kokoro_model) if args.suite != "espeak" else None

    args.output.mkdir(parents=True, exist_ok=True)
    cases = []
    with TemporaryDirectory() as tmp:
        source = Path(tmp) / "source.wav"
        if args.suite == "spelling":
            for key, name, word, decoy, index, phrase in SPELLINGS:
                synthesize(phrase, "", 0, index, source, kokoro)
                seed = 54 + index if index % 2 else None
                telephone_wav(source, args.output / (key + ".wav"), seed, 0.008)
                cases.append(dict(key=key, phrase=phrase, name=name, word=word, spelling=word.upper(), decoy=decoy))
        else:
            for index, (key, name, number, voice, rate, noise, phrase) in enumerate(CONTACTS):
                synthesize(phrase, voice, rate, index, source, kokoro)
                seed = 17 + index if args.suite == "espeak" and noise else None
                telephone_wav(source, args.output / (key + ".wav"), seed, 0.012)
                cases.append(dict(key=key, phrase=phrase, name=name, number=number))

    (args.output / "cases.json").write_text(json.dumps(cases, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
