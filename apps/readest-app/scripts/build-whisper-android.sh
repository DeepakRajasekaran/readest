#!/usr/bin/env bash
# Builds whisper.cpp's whisper-cli for the Android app, which transcribes paired
# audiobooks with it. It is packaged as a native library, since Android starts
# programs only from where it unpacks those. Run after `tauri android init`.
# Usage: NDK_HOME=... scripts/build-whisper-android.sh [arm64-v8a] [x86_64]
set -euo pipefail
cd "$(dirname "$0")/.."

commit=c331e9ca30b539cb5104150cabd654b6d6cd011c
root="${WHISPER_BUILD_DIR:-$PWD/src-tauri/target/whisper-android}"
libs="$PWD/src-tauri/gen/android/app/src/main/jniLibs"

if [ ! -d "$root/src" ]; then
  git init -q "$root/src"
  git -C "$root/src" fetch -q --depth 1 https://github.com/ggml-org/whisper.cpp "$commit"
  git -C "$root/src" checkout -q FETCH_HEAD
fi

build() { # abi, name, extra cmake flags
  local abi=$1 name=$2 dir="$root/$1-$2"
  shift 2
  cmake -S "$root/src" -B "$dir" \
    -DCMAKE_TOOLCHAIN_FILE="$NDK_HOME/build/cmake/android.toolchain.cmake" \
    -DANDROID_ABI="$abi" -DANDROID_PLATFORM=android-26 -DANDROID_STL=c++_static \
    -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
    -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_LLAMAFILE=OFF "$@" >"$dir.log" 2>&1 ||
    { tail -20 "$dir.log"; exit 1; }
  cmake --build "$dir" -j "$(nproc)" --target whisper-cli >>"$dir.log" 2>&1 ||
    { tail -20 "$dir.log"; exit 1; }
  mkdir -p "$libs/$abi"
  cp "$dir/bin/whisper-cli" "$libs/$abi/lib$name.so"
}

for abi in "${@:-arm64-v8a}"; do
  build "$abi" whisper-cli
  # For the CPUs that have it, see find_program in src-tauri/src/whisper_align.rs.
  if [ "$abi" = arm64-v8a ]; then
    build "$abi" whisper-cli-fp16 -DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod+fp16
  fi
done
ls -l "$libs"/*/libwhisper-cli*.so
