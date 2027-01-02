# Supertonic 3, 가중치를 줄인 판

[Supertone/supertonic-3](https://huggingface.co/Supertone/supertonic-3)의 `724fb5abbf5502583fb520898d45929e62f02c0b` 판을 바꾼 것입니다(Modified version). 원래 모델의 권리는 Supertone에 있습니다.

- 바꾼 것: `duration_predictor`, `text_encoder`, `vector_estimator`의 큰 가중치는 int8로, `vocoder`는 int16으로 줄였습니다. 계산은 float32 그대로이고, 다시 학습하지 않았습니다. 바꾼 방법은 `quantize.py`에 있습니다.
- 파일은 4MB씩 잘라 두었습니다. 번호 차례로 이어 붙이면 원래 ONNX 파일이 됩니다.
- 라이선스: `LICENSE`의 OpenRAIL-M. 쓰거나 다시 나눌 때 그 안의 사용 제한(Use restrictions)을 그대로 따라야 합니다.
