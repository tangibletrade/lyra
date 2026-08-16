# Pre-download the local AI models into data/models (transformers.js FileCache layout).
#
# Why this exists: huggingface.co is intermittently reset on some networks (roughly
# half of TLS handshakes fail here). transformers.js has no resume/retry — a reset
# mid-download throws and deletes the partial file, so the cache never fills and every
# analysis job re-downloads from zero. curl with `--retry` + `-C -` (resume) gets
# through; once the files are on disk the engine never touches the network again.
#
#   powershell -File scripts/fetch-models.ps1
#
[CmdletBinding()]
param(
  [string]$ModelsDir
)

$ErrorActionPreference = 'Stop'
# $PSScriptRoot is not populated inside the param block under -File, so resolve here.
if (-not $ModelsDir) {
  $ModelsDir = Join-Path (Split-Path $MyInvocation.MyCommand.Path -Parent) '..\data\models'
}
$ModelsDir = [System.IO.Path]::GetFullPath($ModelsDir)

# repo => files needed at runtime. Keep in sync with apps/engine/src/ai/pipelines.ts
# (the *_quantized / plain .onnx names follow each pipeline's `dtype`).
$Models = @(
  @{ repo = 'onnx-community/whisper-base_timestamped'; files = @(
      'config.json', 'generation_config.json', 'preprocessor_config.json',
      'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json',
      'added_tokens.json', 'normalizer.json', 'merges.txt', 'vocab.json',
      'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'
    ) },
  # Vision-language encoder. SigLIP2 is the default (VISION_MODELS[0]); CLIP
  # stays fetched as the fallback the loader drops to if SigLIP2 is missing,
  # and to keep pre-existing CLIP-indexed libraries searchable until they are
  # re-indexed. SigLIP uses a sentencepiece tokenizer — no merges.txt/vocab.json.
  @{ repo = 'onnx-community/siglip2-base-patch16-224-ONNX'; files = @(
      'config.json', 'preprocessor_config.json', 'tokenizer.json',
      'tokenizer_config.json', 'special_tokens_map.json', 'spiece.model',
      # Which of these the repo publishes varies by export: the split
      # text/vision graphs are what SiglipTextModel/SiglipVisionModel load; the
      # combined model.onnx is the fallback. Missing ones are reported and
      # skipped by the loop below, so listing all three is safe.
      'onnx/text_model.onnx', 'onnx/vision_model.onnx', 'onnx/model.onnx'
    ) },
  @{ repo = 'Xenova/clip-vit-base-patch32'; files = @(
      'config.json', 'preprocessor_config.json', 'tokenizer.json',
      'tokenizer_config.json', 'special_tokens_map.json', 'merges.txt', 'vocab.json',
      'onnx/text_model.onnx', 'onnx/vision_model.onnx'
    ) },
  @{ repo = 'Xenova/all-MiniLM-L6-v2'; files = @(
      'config.json', 'tokenizer.json', 'tokenizer_config.json',
      'special_tokens_map.json', 'onnx/model.onnx'
    ) },
  # Diarization (ai/diarize.ts), auto-reframe (ai/reframe.ts), background
  # removal (ai/remove-bg.ts). All fp32 per their call sites.
  @{ repo = 'Xenova/wavlm-base-plus-sv'; files = @(
      'config.json', 'preprocessor_config.json', 'onnx/model.onnx'
    ) },
  @{ repo = 'Xenova/detr-resnet-50'; files = @(
      'config.json', 'preprocessor_config.json', 'onnx/model.onnx'
    ) },
  @{ repo = 'briaai/RMBG-1.4'; files = @(
      'config.json', 'preprocessor_config.json', 'onnx/model.onnx'
    ) },
  # Caption geometry (ai/text-regions.ts). PP-OCRv5's DB text DETECTION head,
  # run directly on onnxruntime-node rather than through transformers.js, which
  # has no text detector. Detection only - we never read what the text says,
  # just where it is and how big. 4.6MB.
  @{ repo = 'PaddlePaddle/PP-OCRv5_mobile_det_onnx'; files = @(
      'inference.onnx', 'inference.yml'
    ) },
  # Smart-mask segmentation (ai/sam2.ts). Split encoder/decoder SAM2 export
  # (SamExporter convention), run directly on onnxruntime-node like PP-OCR
  # above — point/box prompt only, no text-prompt tower in this export.
  # Smallest published SAM2 ONNX checkpoint (~148MB total); confirmed by
  # actually loading and running both graphs (see SAM2-SPEC.md).
  @{ repo = 'onnx-community/sam2-hiera-tiny'; files = @(
      'preprocessor_config.json',
      'onnx/vision_encoder.onnx', 'onnx/prompt_encoder_mask_decoder.onnx'
    ) }
)

$failed = @()
foreach ($m in $Models) {
  foreach ($f in $m.files) {
    $dest = Join-Path $ModelsDir (Join-Path $m.repo ($f -replace '/', '\'))
    $dir = Split-Path $dest -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    if ((Test-Path $dest) -and (Get-Item $dest).Length -gt 0) {
      Write-Host "have  $($m.repo)/$f"
      continue
    }
    $url = "https://huggingface.co/$($m.repo)/resolve/main/$f"
    Write-Host "get   $($m.repo)/$f"
    # -C - resumes a partial file; --retry-all-errors covers the TLS resets.
    # --ssl-no-revoke: weights redirect to us.aws.cdn.hf.co, where schannel's CRL
    # check fails with CRYPT_E_REVOCATION_OFFLINE and kills the handshake.
    curl.exe -sS -L -C - --retry 25 --retry-delay 2 --retry-all-errors --ssl-no-revoke `
      --connect-timeout 20 --max-time 900 -o $dest $url
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $dest) -or (Get-Item $dest).Length -eq 0) {
      # `added_tokens.json` etc. are optional per-repo; report and keep going.
      Write-Warning "failed: $url"
      $failed += "$($m.repo)/$f"
      if (Test-Path $dest) { Remove-Item $dest -Force }
    }
  }
}

$total = (Get-ChildItem $ModelsDir -Recurse -File | Measure-Object -Property Length -Sum)
Write-Host ""
Write-Host ("cache: {0} files, {1:N0} MB in {2}" -f $total.Count, ($total.Sum / 1MB), $ModelsDir)
if ($failed.Count -gt 0) { Write-Warning ("could not fetch: " + ($failed -join ', ')) }
