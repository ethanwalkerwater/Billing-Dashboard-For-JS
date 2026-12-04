"""diar-worker 冒烟：把 tests/fixtures/smoke-2voices.s16le.gz（macOS「婷婷」「美佳」合成的两人对话，非真实录音）
按 App 的 stdin 协议喂给 worker，检查 done 和时间线；给了 --ref 就和参考时间线逐 10 ms 比角色。
  python smoke.py --worker <exe> --models <包根> --out <目录> [--ref <timeline.bin>] [--min-agree 0.9]
  python smoke.py --pack-url <tar.gz 地址> --out <目录> [--ref ...]   # 下载模型包，解到带中文和空格的目录里跑包里的 worker
只用标准库（CI 的 Windows 机器上直接跑）。"""
import argparse, gzip, json, os, struct, subprocess, sys, tarfile, urllib.request
from array import array
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEG = 30 * 16000


def frames(pcm):
    for seq, s in enumerate(range(0, len(pcm), SEG), 1):
        chunk = pcm[s:s + SEG]
        loud = array("f", (sum(x * x for x in chunk[i:i + 160]) / 160 / 32768 ** 2 for i in range(0, len(chunk) - 159, 160)))
        body = struct.pack("<III", seq, 1000 * seq, len(chunk)) + chunk.tobytes() + struct.pack("<I", len(loud)) + loud.tobytes()
        yield struct.pack("<BI", 1, len(body)) + body
    yield struct.pack("<BI", 2, 0)


def decode(path):
    raw = gzip.decompress(Path(path).read_bytes())
    assert raw[:5] == b"JSDT\x01", "不是 JSDT v1"
    o = 5
    def u32():
        nonlocal o
        o += 4
        return struct.unpack_from("<I", raw, o - 4)[0]
    hl = u32(); header = json.loads(raw[o:o + hl]); o += hl
    segs = [struct.unpack_from("<III", raw, o + 12 * i) for i in range(u32())]; o += 12 * len(segs)
    n = u32(); turns = [struct.unpack_from("<IIB", raw, o + 9 * i) for i in range(n)]; o += 9 * n
    return header, segs, turns


def raster(turns, n):
    r = bytearray(b"\xff" * n)  # 255 = 没人说话；0 = 老师，1 = 学生
    for a, b, role in turns:
        r[a:min(b, n)] = bytes([role]) * (min(b, n) - a)
    return r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--worker"); ap.add_argument("--models"); ap.add_argument("--pack-url")
    ap.add_argument("--out", required=True); ap.add_argument("--ref"); ap.add_argument("--min-agree", type=float, default=0.9)
    a = ap.parse_args()
    out = Path(a.out).resolve(); out.mkdir(parents=True, exist_ok=True)
    if a.pack_url:
        pack = out / "菁仕 课堂" / "models"
        pack.mkdir(parents=True, exist_ok=True)
        tgz = out / "pack.tar.gz"
        urllib.request.urlretrieve(a.pack_url, tgz)
        with tarfile.open(tgz) as t:
            t.extractall(pack, **({"filter": "data"} if hasattr(tarfile, "data_filter") else {}))
        exe = "diar-worker.exe" if os.name == "nt" else "diar-worker"
        a.worker, a.models = str(pack / exe), str(pack)
    pcm = array("h", gzip.decompress((HERE.parent / "tests/fixtures/smoke-2voices.s16le.gz").read_bytes()))
    if sys.byteorder != "little":
        pcm.byteswap()
    p = subprocess.Popen([a.worker, "run", "--models", a.models, "--out", str(out / "输出 目录")], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    for f in frames(pcm):
        p.stdin.write(f)
    p.stdin.close()
    lines = [json.loads(l) for l in p.stdout.read().decode().splitlines() if l.strip()]
    p.wait()
    print("\n".join(json.dumps(l, ensure_ascii=False) for l in lines if l["type"] != "progress"))
    assert p.returncode == 0 and lines[-1]["type"] == "done", f"worker 退出码 {p.returncode}"
    tl = out / "输出 目录" / "timeline.bin"
    header, segs, turns = decode(tl)
    n = len(pcm) // 160
    print(f"段 {len(segs)}，话段 {len(turns)}，定老师方式 {header['naming']}，老师 {sum(b - a for a, b, r in turns if r == 0) / 100:.1f} 秒")
    assert len(segs) == -(-len(pcm) // SEG) and turns, "时间线内容不对"
    if a.ref:
        mine, ref = raster(turns, n), raster(decode(a.ref)[2], n)
        agree = sum(x == y for x, y in zip(mine, ref)) / n
        print(f"与参考时间线逐 10 ms 一致率 {agree:.2%}")
        assert agree >= a.min_agree, "与参考差太多"


main()
