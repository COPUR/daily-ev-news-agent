# Scope - sagemaker-dg-6000:0801-1000

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`
- Page window: `0801-1000`
- Theme pair: `deployment_inference` + `security_network`
- Diagram count in band: `39`

## Lab Brief
Design an inference deployment plan using this range. How will you choose endpoint mode, rollout safely, and enforce latency/SLO targets? Include an explicit iam tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0801): "arn:aws:iam::*:role/service-role/AmazonSageMaker-ExecutionRole-*" Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E2 (p.0829): "tracking_shuffled_objects_three_objects", Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E3 (p.0858): Ensure that the SageMaker execution role you use to run evaluation has AWS Lambda permissions. Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E4 (p.0886): South America (São Paulo) Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E5 (p.0915): review the license terms in the License agreement section. If the terms are acceptable Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E6 (p.0943): Supported models reference Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E7 (p.0972): 'CostPerInference': 3.3625731248321244e-06, Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E8 (p.1000): pattern, new users spawn at timed intervals (or steps) at a rate you specify. Choose one of Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.

## Problem Model
- Current-state constraints: `endpoint mode selection`, `rollout safety`, `slo control`.
- Secondary constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Scope is limited to page window `0801-1000` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-6000/images/page-0804-img-01.png` (referenced on p.0804).
- `aws-sgmkr-ml/output/sagemaker-dg-6000/images/page-0805-img-01.png` (referenced on p.0805).
