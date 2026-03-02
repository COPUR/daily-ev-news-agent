# Scope - sagemaker-dg-8000:0601-0800

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`
- Page window: `0601-0800`
- Theme pair: `security_network` + `training_optimization`
- Diagram count in band: `3`

## Lab Brief
Design a security control plane for this page range. How will you enforce least privilege, key management, and network isolation while keeping operations practical? Include an explicit training tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0601): this model's eﬃcacy in a particular use case and your organization's risk rating of the model. For Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E2 (p.0629): visible in the resouce catalog, but the individuals whose subscription requests you've approved can Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E3 (p.0658): potential for graph networks in practical AI applications is highlighted in the Amazon SageMaker Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E4 (p.0686): For a full example that shows how to test a custom container locally and push it to an Amazon ECR Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E5 (p.0715): • If you provide only ContainerArguments, SageMaker AI assumes that the Docker container Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E6 (p.0743): inference from images in a private Docker registry. The private registry must be accessible from an Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E7 (p.0772): don't use the root user for everyday tasks. For tasks that require root user credentials, see Tasks Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E8 (p.0800): Amazon SageMaker Ground Truth and Amazon Augmented AI work teams fall into one of three Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.

## Problem Model
- Current-state constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Secondary constraints: `training baselines`, `tuning strategy`, `failure detection`.
- Scope is limited to page window `0601-0800` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-8000/images/page-0636-img-01.png` (referenced on p.0636).
- `aws-sgmkr-ml/output/sagemaker-dg-8000/images/page-0646-img-01.png` (referenced on p.0646).
