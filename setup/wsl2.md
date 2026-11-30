# Running the pipeline in WSL2

Ubuntu 24.04 in WSL2 on Windows 11 runs the Ubuntu pipeline unchanged.

- `nvidia-smi` inside WSL must show the GPU. Use the Windows NVIDIA driver; do not install a Linux driver inside WSL.
- CUDA toolkit 12.8 inside WSL: the WSL-Ubuntu package (`cuda-toolkit-12-8`), not the full `cuda` metapackage.
- `bash setup/ubuntu.sh` (COLMAP and gsplat compile for the GPU; about an hour).
- Keep videos and run folders on the WSL disk, never under `/mnt/c`: Windows-drive access from WSL is many times slower.

## Check it works

```bash
PY=../work/env/bin/python
$PY -c "import torch, gsplat; from gsplat import csrc; print(torch.cuda.get_device_name(0), gsplat.__version__)"
$PY pipeline/run.py test/sample/R01_FF_CommonRoom.mp4 --measurements test/sample/measurements.json --id sample --name Sample --steps 2000
```

The last command must finish with "Done" and print held-out quality.

## Viewer from WSL

`cd viewer && npm ci && npm run dev -- --host` and open the printed address in a Windows browser.
