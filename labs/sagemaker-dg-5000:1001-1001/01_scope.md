# Scope - sagemaker-dg-5000:1001-1001

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`
- Page window: `1001-1001`
- Theme pair: `distributed_hyperpod` + `pipeline_registry`
- Diagram count in band: `0`

## Lab Brief
Design a distributed training strategy for this segment. How will you choose parallelism mode, validate scaling efficiency, and harden recovery for cluster failures? Include an explicit pipeline tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.1001): 5. Install Elastic Fabric Adapter (EFA) software for Amazon EC2 network communication. Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`.
- E2 (p.1001): RUN DEBIAN_FRONTEND=noninteractive apt-get update Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`.
- E3 (p.1001): RUN mkdir /tmp/efa \ Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`.
- E4 (p.1001): && curl --silent -O https://efa-installer.amazonaws.com/aws-efa-installer- Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`.
- E5 (p.1001): ${EFA_VERSION}.tar.gz \ Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`.
- E6 (p.1001): && tar -xf aws-efa-installer-${EFA_VERSION}.tar.gz \ Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`.
- E7 (p.1001): && cd aws-efa-installer \ Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`.
- E8 (p.1001): && ./efa_installer.sh -y --skip-kmod -g \ Source: `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md`.

## Problem Model
- Current-state constraints: `parallelism strategy`, `scaling efficiency`, `recovery design`.
- Secondary constraints: `stage contracts`, `promotion gates`, `artifact lineage`.
- Scope is limited to page window `1001-1001` and all cited controls are traceable to this segment.

## Diagram/Image References
- Available image references in this band: `0` (< 2). Evidence is grounded in text on p.1001 and p.1001.
- If new visuals are added under `aws-sgmkr-ml/output/sagemaker-dg-5000/images/`, map them to this segment with page citations.
