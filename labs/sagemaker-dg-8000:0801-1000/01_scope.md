# Scope - sagemaker-dg-8000:0801-1000

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`
- Page window: `0801-1000`
- Theme pair: `security_network` + `studio_platform`
- Diagram count in band: `0`

## Lab Brief
Design a security control plane for this page range. How will you enforce least privilege, key management, and network isolation while keeping operations practical? Include an explicit studio tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0801): You can restrict user access to a speciﬁc work team using one of these types or the work team ARN. Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E2 (p.0829): You can replace the aws:SourceArn in this template with the full ARN of one speciﬁc processing Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E3 (p.0858): If your input is encrypted using server-side encryption with an AWS KMS–managed key (SSE-KMS), Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E4 (p.0886): your users access to Studio Classic and have them assume their persona role either directly through Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E5 (p.0915): region:account-id :hyper- Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E6 (p.0943): "elasticfilesystem:DescribeMountTargets", Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E7 (p.0972): "Resource": "arn:aws:sagemaker:*:*:pipeline/*canvas-data-prep*" Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.
- E8 (p.1000): tracking these changes. For automatic alerts about changes to this page, subscribe to the RSS feed Source: `aws-sgmkr-ml/output/sagemaker-dg-8000/document.md`.

## Problem Model
- Current-state constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Secondary constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Scope is limited to page window `0801-1000` and all cited controls are traceable to this segment.

## Diagram/Image References
- Available image references in this band: `0` (< 2). Evidence is grounded in text on p.0801 and p.0829.
- If new visuals are added under `aws-sgmkr-ml/output/sagemaker-dg-8000/images/`, map them to this segment with page citations.
