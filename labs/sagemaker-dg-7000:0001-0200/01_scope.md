# Scope - sagemaker-dg-7000:0001-0200

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`
- Page window: `0001-0200`
- Theme pair: `deployment_inference` + `security_network`
- Diagram count in band: `27`

## Lab Brief
Design an inference deployment plan using this range. How will you choose endpoint mode, rollout safely, and enforce latency/SLO targets? Include an explicit iam tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0001): are met, the Inference Recommender job stops. For this example, specify the following ﬁelds Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E2 (p.0029): Finally, you can optionally ﬁll out the Advanced options section, which looks like the following Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E3 (p.0058): The following example demonstrates how to create a bidirectional streaming client that sends Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E4 (p.0086): constructs the absolute path of the model by combining the preﬁx that is provided as part of the Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E5 (p.0115): TargetContainerHostname ﬁeld matches one of the speciﬁed regular expressions in the Deny Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E6 (p.0143): SageMaker AI publishes the container logs for endpoints that deploy an inference pipeline to Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E7 (p.0172): • It hosts one or more inference components. An endpoint can scale to and from zero instances Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.
- E8 (p.0200): installed in SageMaker Studio Classic, and SageMaker Notebook instances. If you need to install the Source: `aws-sgmkr-ml/output/sagemaker-dg-7000/document.md`.

## Problem Model
- Current-state constraints: `endpoint mode selection`, `rollout safety`, `slo control`.
- Secondary constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Scope is limited to page window `0001-0200` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-7000/images/page-0015-img-01.png` (referenced on p.0015).
- `aws-sgmkr-ml/output/sagemaker-dg-7000/images/page-0026-img-01.png` (referenced on p.0026).
