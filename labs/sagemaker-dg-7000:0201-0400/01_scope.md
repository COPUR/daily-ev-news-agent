# Scope - sagemaker-dg-7000:0201-0400

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`
- Page window: `0201-0400`
- Theme pair: `deployment_inference` + `security_network`
- Diagram count in band: `15`

## Lab Brief
Design an inference deployment plan using this range. How will you choose endpoint mode, rollout safely, and enforce latency/SLO targets? Include an explicit iam tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0201): • The request consists of two records, and the response includes their probabilities, and the Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E2 (p.0229): The following topic describes the prerequisites that you must complete before creating a serverless Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E3 (p.0258): To delete a scaling policy to your model, use the DeleteScalingPolicy Application Auto Scaling Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E4 (p.0286): To specify the metrics and target values for a scaling policy, you conﬁgure a target-tracking scaling Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E5 (p.0315): Deploy large models for inference with TorchServe Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E6 (p.0343): the instances in the blue ﬂeet. In this example, SageMaker AI waits for 5 minutes after the ﬁnal Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E7 (p.0372): You can use popular model servers, such as TorchServe, DJL Serving, and Triton Inference Server, to Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E8 (p.0400): the devices in your device ﬂeet. Then, attach a policy to authorize your devices to interact with Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.

## Problem Model
- Current-state constraints: `endpoint mode selection`, `rollout safety`, `slo control`.
- Secondary constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Scope is limited to page window `0201-0400` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-7000/images/page-0224-img-01.png` (referenced on p.0224).
- `aws-sgmkr-ml/output/sagemaker-dg-7000/images/page-0237-img-01.png` (referenced on p.0237).
