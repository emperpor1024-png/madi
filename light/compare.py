"""원본 소리와 견준다. 파형 차이(SNR)와, 귀에 가까운 로그 스펙트럼 차이(dB)를 잰다."""
import sys, numpy as np, wave
def spec(x, n=1024, h=256):
    f = np.lib.stride_tricks.sliding_window_view(x, n)[::h] * np.hanning(n)
    return 20 * np.log10(np.abs(np.fft.rfft(f)) + 1e-3)
for out in sys.argv[2:]:
    row = []
    for n in range(4):
        a, b = (np.fromfile(f"{d}/{n}.f32", np.float32) for d in (sys.argv[1], out))
        snr = 10 * np.log10((a**2).sum() / max(((a - b)**2).sum(), 1e-12))
        A, B = spec(a), spec(b); loud = A.max(1) > A.max() - 45
        row.append(f"SNR {snr:.1f}dB LSD {np.sqrt(((A-B)[loud]**2).mean(1)).mean():.2f}dB 크기 {np.sqrt((b**2).mean()/(a**2).mean()):.3f}")
    print(out, " | ".join(row))
for out in sys.argv[1:]:
    for n in range(4):
        x = np.fromfile(f"{out}/{n}.f32", np.float32)
        with wave.open(f"wav/{out}-{n}.wav", "wb") as w: w.setparams((1, 2, 44100, 0, "NONE", "")); w.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())
