# Scope - sagemaker-dg-4000:0201-0400

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`
- Page window: `0201-0400`
- Theme pair: `security_network` + `studio_platform`
- Diagram count in band: `9`

## Lab Brief
Design a security control plane for this page range. How will you enforce least privilege, key management, and network isolation while keeping operations practical? Include an explicit studio tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0201): "TaskDescription": "Review the image and instructions. Complete the Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E2 (p.0229): special catch-all value (*), then all keys are considered to be matched to the condition. You can Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E3 (p.0258): when working on your tasks. Use the instructions on this page to create a worker task template in Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E4 (p.0286): (YYYY), month (MM), day (DD), hour (HH), minute (MM), second (SS), and millisecond (mmm). The date Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E5 (p.0315): "arn:aws:glue:us-east-1:111122223333:database/db-name" Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E6 (p.0343): by user proﬁles sharing the same execution role will also be listed unless the visibility of their Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E7 (p.0372): clusters without leaving your JupyterLab or Studio Classic notebooks. You can additionally monitor Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E8 (p.0400): information on each available parameter, see Conﬁguring an application in the EMR Serverless Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.

## Problem Model
- Current-state constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Secondary constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Scope is limited to page window `0201-0400` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-4000/images/page-0209-img-01.png` (referenced on p.0209).
- `aws-sgmkr-ml/output/sagemaker-dg-4000/images/page-0211-img-01.png` (referenced on p.0211).
