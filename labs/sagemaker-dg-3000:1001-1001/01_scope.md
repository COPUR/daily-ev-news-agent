# Scope - sagemaker-dg-3000:1001-1001

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`
- Page window: `1001-1001`
- Theme pair: `security_network` + `data_labeling`
- Diagram count in band: `0`

## Lab Brief
Design a security control plane for this page range. How will you enforce least privilege, key management, and network isolation while keeping operations practical? Include an explicit ground truth tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.1001): "arn:aws:s3:::your-bucket-name", Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E2 (p.1001): "arn:aws:s3:::your-bucket-name/*" Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E3 (p.1001): "Version":"2012-10-17", Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E4 (p.1001): "Service": "sagemaker-ground-truth- Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E5 (p.1001): plus.amazonaws.com" Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E6 (p.1001): "Action": "sts:AssumeRole" Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E7 (p.1001): Choose Request a project. Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E8 (p.1001): Once you create a project, you can ﬁnd it on the SageMaker Ground Truth Plus page, under the Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.

## Problem Model
- Current-state constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Secondary constraints: `label policy`, `quality gates`, `relabel triggers`.
- Scope is limited to page window `1001-1001` and all cited controls are traceable to this segment.

## Diagram/Image References
- Available image references in this band: `0` (< 2). Evidence is grounded in text on p.1001 and p.1001.
- If new visuals are added under `aws-sgmkr-ml/output/sagemaker-dg-3000/images/`, map them to this segment with page citations.
