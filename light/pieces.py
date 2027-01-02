"""줄인 파일을 4MB씩 잘라 놓고, 앱에 적을 크기와 확인값을 찍는다. 실행: pieces.py <나올 폴더> <파일...>"""
import hashlib, pathlib, sys
out = pathlib.Path(sys.argv[1]); out.mkdir(exist_ok=True); PIECE = 4 * 1024 * 1024
for path in map(pathlib.Path, sys.argv[2:]):
    data = path.read_bytes()
    for i in range(0, len(data), PIECE): (out / f"{path.name}.{i // PIECE}").write_bytes(data[i:i + PIECE])
    print("LIGHT", path.name, len(data), hashlib.sha256(data).hexdigest())
