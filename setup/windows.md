# Setup on Windows 11 with an NVIDIA GPU

The pipeline runs on Windows the same as on Ubuntu. Everything goes into `work\` next to the repository. Use short paths without spaces, for example `C:\namma\namma-space` and `C:\namma\work`.

## 1. Install once

- NVIDIA driver, recent (570 or newer for an RTX 5090).
- Python 3.12 (python.org, tick "Add to PATH").
- Node.js 22 LTS.
- Git, CUDA Toolkit 12.8 and Visual Studio 2022 Build Tools with "Desktop development with C++". Use an x64 Developer PowerShell so the compiler is on `PATH`.

## 2. Repository and Python environment

From the root of your Namma Space checkout, run:

```powershell
py -3.12 -m venv ..\work\env
..\work\env\Scripts\python -m pip install -U pip
..\work\env\Scripts\pip install torch==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cu128
..\work\env\Scripts\pip install ninja setuptools wheel
git clone --recursive --depth 1 --branch v1.5.3 https://github.com/nerfstudio-project/gsplat.git ..\work\gsplat
..\work\env\Scripts\pip install --no-build-isolation ..\work\gsplat
..\work\env\Scripts\pip install -r requirements.txt
```

The gsplat build uses the CUDA and PyTorch versions installed above. WSL2 users can follow the [Ubuntu setup](wsl2.md).

## 3. COLMAP

Download `colmap-x64-windows-cuda.zip` from the COLMAP 4.2.1 release ([downloads](https://github.com/colmap/colmap/releases/tag/4.2.1)) and unzip it so that `..\work\colmap\bin\colmap.exe` exists. The pipeline finds it there (or set `NAMMA_COLMAP`).

## 4. Viewer

```powershell
cd viewer; npm ci; npm test; cd ..
```

## 5. Check it works

```powershell
..\work\env\Scripts\python -c "import torch, gsplat; from gsplat import csrc; print(torch.cuda.get_device_name(0), gsplat.__version__)"
..\work\colmap\bin\colmap.exe -h
..\work\env\Scripts\python pipeline\run.py test\sample\R01_FF_CommonRoom.mp4 --measurements test\sample\measurements.json --id sample --name Sample --steps 2000
```

The last command runs the whole pipeline on the sample video. It must finish with "Done" and print held-out quality.

Commands in the README use `../work/env/bin/python`; on Windows that is `..\work\env\Scripts\python`.

## Notes

- Add `C:\namma` to Windows Defender exclusions: scanning thousands of frames and checkpoints slows every stage.
- Windows can hold files open for a moment; the pipeline retries deletes. If a stage still fails on a locked file, close Explorer windows on the run folder and rerun.
