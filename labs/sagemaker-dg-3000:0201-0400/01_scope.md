# Scope - sagemaker-dg-3000:0201-0400

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`
- Page window: `0201-0400`
- Theme pair: `distributed_hyperpod` + `security_network`
- Diagram count in band: `0`

## Lab Brief
Design a distributed training strategy for this segment. How will you choose parallelism mode, validate scaling efficiency, and harden recovery for cluster failures? Include an explicit iam tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0201): 4. Monitor the NodePool status to ensure the Ready condition in status is set to True: Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E2 (p.0229): Use this method if you need more control over the installation conﬁguration or if the EKS Add-on is Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E3 (p.0258): If your cluster uses GPU partitioning with MIG, you can request speciﬁc MIG proﬁles by Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E4 (p.0286): image: 763104351884.dkr.ecr.us-west-2.amazonaws.com/djl-inference:0.32.0-lmi14.0.0- Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E5 (p.0315): time. If issues persist, review the inference operator logs for speciﬁc error messages to Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E6 (p.0343): The following list is a full set of SageMaker HyperPod APIs for submitting action requests in JSON Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E7 (p.0372): distributed machine learning workloads and high-performance computing. These AMIs enhance Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E8 (p.0400): • aws CLI v2 version: aws-cli/1.44.21 Python/3.10.17 Linux/5.10.247-246.989.amzn2.x86_64 Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.

## Problem Model
- Current-state constraints: `parallelism strategy`, `scaling efficiency`, `recovery design`.
- Secondary constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Scope is limited to page window `0201-0400` and all cited controls are traceable to this segment.

## Diagram/Image References
- Available image references in this band: `0` (< 2). Evidence is grounded in text on p.0201 and p.0229.
- If new visuals are added under `aws-sgmkr-ml/output/sagemaker-dg-3000/images/`, map them to this segment with page citations.
