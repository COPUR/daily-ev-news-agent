# Scope - sagemaker-dg-8000:1001-1001

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`
- Page window: `1001-1001`
- Theme pair: `security_network` + `studio_platform`
- Diagram count in band: `0`

## Lab Brief
Design a security control plane for this page range. How will you enforce least privilege, key management, and network isolation while keeping operations practical? Include an explicit studio tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.1001): AWS managed policy: AmazonSageMakerGeospatialFullAccess Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E2 (p.1001): This policy grants permissions that allow full access to Amazon SageMaker geospatial through the Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E3 (p.1001): AWS Management Console and SDK. Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E4 (p.1001): Permissions details Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E5 (p.1001): This AWS managed policy includes the following permissions. Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E6 (p.1001): • sagemaker-geospatial – Allows principals full access to all SageMaker geospatial resources. Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E7 (p.1001): • iam – Allows principals to pass an IAM role to SageMaker geospatial. Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E8 (p.1001): "Version":"2012-10-17", Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.

## Problem Model
- Current-state constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Secondary constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Scope is limited to page window `1001-1001` and all cited controls are traceable to this segment.

## Diagram/Image References
- Available image references in this band: `0` (< 2). Evidence is grounded in text on p.1001 and p.1001.
- If new visuals are added under `aws-sgmkr-ml/output/sagemaker-dg-8000/images/`, map them to this segment with page citations.
