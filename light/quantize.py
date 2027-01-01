"""공식 supertonic-3의 가중치만 int8로 줄인다. 계산은 그대로 float32로 한다. 실행: quantize.py <원본 폴더> <새 폴더>"""
import sys, pathlib, collections
import numpy as np, onnx
from onnx import helper, numpy_helper, TensorProto

def light(src, dst, bits=8, only=None):
    model = onnx.load(src)
    graph = model.graph
    used = collections.defaultdict(list)
    for node in graph.node:
        for at, name in enumerate(node.input): used[name].append((node.op_type, at))
    keep, new, nodes, kinds, left = [], [], [], collections.Counter(), collections.Counter()
    for init in graph.initializer:
        uses = used[init.name]
        ops = {op for op, _ in uses}
        size = int(np.prod(init.dims))
        ok = init.data_type == TensorProto.FLOAT and len(init.dims) >= 2 and size >= 4096 and ops <= {"Conv", "ConvTranspose", "MatMul", "Gemm", "Gather"}
        if not ok:
            if init.data_type == TensorProto.FLOAT: left[",".join(sorted(ops))] += size * 4
            keep.append(init); continue
        w = numpy_helper.to_array(init)
        top = 127 if bits == 8 else 32767
        # 출력 채널마다 따로 눈금을 잡는다. MatMul은 마지막 축, 나머지는 첫 축이 출력이다.
        axis = w.ndim - 1 if ops == {"MatMul"} else 1 if ops == {"ConvTranspose"} else 0
        others = tuple(i for i in range(w.ndim) if i != axis)
        scale = np.maximum(np.abs(w).max(axis=others), 1e-8).astype(np.float32) / top
        shape = [1] * w.ndim; shape[axis] = -1
        q = np.clip(np.round(w / scale.reshape(shape)), -top, top).astype(np.int8 if bits == 8 else np.int16)
        new += [numpy_helper.from_array(q, init.name + "_q"), numpy_helper.from_array(scale, init.name + "_s")]
        nodes.append(helper.make_node("DequantizeLinear", [init.name + "_q", init.name + "_s"], [init.name], axis=axis, name=init.name + "_dq", domain="" if bits == 8 else "com.microsoft"))
        kinds[",".join(sorted(ops))] += size
    del graph.initializer[:]
    graph.initializer.extend(keep + new)
    rest = list(graph.node); del graph.node[:]
    graph.node.extend(nodes + rest)
    if bits == 16 and not any(o.domain == "com.microsoft" for o in model.opset_import): model.opset_import.append(helper.make_opsetid("com.microsoft", 1))
    onnx.save(model, dst)
    print(src.name, "opset", model.opset_import[0].version, f"{src.stat().st_size/1e6:.1f}MB -> {dst.stat().st_size/1e6:.1f}MB", dict(kinds), "float left", dict(left), flush=True)

a, b = map(pathlib.Path, sys.argv[1:3]); b.mkdir(exist_ok=True)
for name in ["duration_predictor", "text_encoder", "vector_estimator", "vocoder"]: light(a / f"{name}.onnx", b / f"{name}.onnx", int(sys.argv[3]))
