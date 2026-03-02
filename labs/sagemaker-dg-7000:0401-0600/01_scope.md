# Scope - sagemaker-dg-7000:0401-0600

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`
- Page window: `0401-0600`
- Theme pair: `deployment_inference` + `security_network`
- Diagram count in band: `24`

## Lab Brief
Design an inference deployment plan using this range. How will you choose endpoint mode, rollout safely, and enforce latency/SLO targets? Include an explicit iam tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0401): an Amazon S3 bucket. Edge Manager also stores sample data from your device ﬂeet in Amazon Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E2 (p.0429): https://console.aws.amazon.com/sagemaker/. Before continuing, make sure you have satisﬁed the Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E3 (p.0458): Unloads a previously loaded model. It is identiﬁed via the model alias which was provided during Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E4 (p.0486): that contains your model artifacts in the Location of model artifacts input ﬁeld. Your Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E5 (p.0515): After creating a SageMaker AI model, create the endpoint conﬁguration using the create- Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E6 (p.0543): X86_LinuxX86_Windo Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E7 (p.0572): single value or a list of values. Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E8 (p.0600): Use the following example to create a new endpoint. The example uses an inference AMI version Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.

## Problem Model
- Current-state constraints: `endpoint mode selection`, `rollout safety`, `slo control`.
- Secondary constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Scope is limited to page window `0401-0600` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-7000/images/page-0422-img-01.png` (referenced on p.0422).
- `aws-sgmkr-ml/output/sagemaker-dg-7000/images/page-0423-img-01.png` (referenced on p.0423).
