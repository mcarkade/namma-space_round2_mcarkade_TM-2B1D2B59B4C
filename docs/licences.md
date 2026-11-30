# Licences of everything we ship or run

Checked against the licence files and package metadata of the installed versions. The project uses the [MIT licence](../LICENSE), with the upstream [Apache 2.0 licence](Apache-2.0.txt) retained for the adapted gsplat code. "Commercial use" means the licence allows it; GPL and LGPL allow it too, with conditions when you distribute the software.

## In the website (served to visitors)

| Software | Version | Licence | Commercial use | Note |
|---|---|---|---|---|
| Our viewer code (`viewer/src`) | | ours (MIT in `viewer/package.json`) | yes | |
| three.js | 0.186.1 | MIT | yes | the only production dependency besides Spark (`npm ls --omit=dev`) |
| Spark (`@sparkjsdev/spark`) | 2.4.0 | MIT | yes | splat rendering |
| Vite | 8.3.5 | MIT | yes | build tool only, not in the served files |
| Test house (`scene.ply`, `nav.bin`) | | ours | yes | synthetic fixture |

## Pipeline code and runtime dependencies

| Software | Version | Licence | Commercial use | Note |
|---|---|---|---|---|
| Our pipeline code (`pipeline/`) | | MIT | yes | `train.py` and `bilagrid.py` adapt gsplat’s examples and retain their Apache-2.0 notices |
| COLMAP | 4.2.1 | BSD-3-Clause | yes | built from source, GUI and ONNX off; its own `COPYING.txt` notes that dependencies are licensed separately |
| pycolmap | 4.2.1 | BSD-3-Clause | yes | |
| COLMAP vocabulary tree (`vocab_tree_faiss_flickr100K_words256K.bin`) | from the COLMAP 3.11.1 release | COLMAP project release asset | yes | downloaded by `pipeline/common.py` |
| gsplat | 1.5.3 | Apache-2.0 | yes | built from source; bundles GLM (MIT) |
| PyTorch | 2.8.0 (CUDA 12.8 build) | BSD-3-Clause | yes | |
| torchvision | 0.23.0 | BSD-3-Clause | yes | |
| Triton | 3.4.0 | MIT | yes | installed with PyTorch |
| NVIDIA CUDA runtime wheels, CUDA toolkit | 12.8 | NVIDIA proprietary licence / EULA, free | yes | not open source; free to use |
| NumPy | 2.5.4 | BSD-3-Clause (plus 0BSD, MIT, Zlib, CC0 parts) | yes | |
| SciPy | 1.18.1 | BSD-3-Clause | yes | |
| OpenCV (opencv-python) | 5.1.0 | Apache-2.0 | yes | |
| Pillow | 13.0.0 | MIT-CMU | yes | |
| pillow-heif | 1.8.1 | source BSD-3-Clause; binary wheel GPLv2 | yes | reads iPhone HEIC photos; the wheel bundles x265 (GPLv2), libheif and libde265 (LGPLv3) |
| imageio | 2.38.2 | BSD-2-Clause | yes | |
| torchmetrics | 1.9.0 | Apache-2.0 | yes | SSIM and LPIPS for evaluation only |
| LPIPS weights | | BSD-2-Clause (LPIPS layers, bundled in torchmetrics); AlexNet backbone from torchvision, trained on ImageNet | evaluation only | not part of anything we ship |
| jaxtyping | 0.3.11 | MIT | yes | |
| ninja | 1.13.2 | Apache-2.0 | yes | build tool |
| rich | 15.0.0 | MIT | yes | |
| FFmpeg | 6.1.1 (Ubuntu package) | GPL (built with `--enable-gpl`) | yes | run as a separate program to read video frames |
| Node.js | 22 | MIT | yes | runs Spark's SPZ encoder in `pipeline/spz.mjs` and the viewer tooling |
| Python | 3.12 | PSF License | yes | |

`pipeline/spz.mjs` does not contain our own SPZ writer: it calls Spark's `transcodeSpz` encoder (MIT), so the viewer reads exactly what the encoder writes.

`pipeline/ply.py` reads and writes the PLY files used by the pipeline. Its tests cover the supported formats.

## Hosting

| Service | Plan | Terms | Note |
|---|---|---|---|
| Vercel | Hobby (free) | [Terms of Service](https://vercel.com/legal/terms) | The viewer can be hosted as a static site. |

## Methods (papers, not software)

3D Gaussian Splatting (Kerbl et al., SIGGRAPH 2023); 3DGS as MCMC (Kheradmand et al., NeurIPS 2024); bilateral grids for appearance (Wang et al., 2024); LPIPS (Zhang et al., CVPR 2018); the Crété-Roffet no-reference blur metric (2007).
