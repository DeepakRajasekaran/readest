package com.readest.native_tts

// Turns interleaved PCM into mono at a lower rate, as it comes in. Each sample
// is the mean of the input it covers, which is enough of a low-pass for speech
// recognition. Separate from the decoder so it can be tested on the JVM.
internal class MonoResampler(
    inputRate: Int,
    private val channels: Int,
    outputRate: Int,
    private val emit: (Float) -> Unit,
) {
    private val step = inputRate.toDouble() / outputRate
    private var frame = 0L
    private var emitted = 0L
    private var sum = 0f
    private var count = 0

    /** `sample(i)` is the i-th sample, in -1..1, of `frames` frames. */
    fun add(frames: Int, sample: (Int) -> Float) {
        for (i in 0 until frames) {
            var mixed = 0f
            for (channel in 0 until channels) mixed += sample(i * channels + channel)
            sum += mixed / channels
            count += 1
            frame += 1
            if (frame < (emitted + 1) * step) continue
            val mean = sum / count
            // More than once when the input has the lower rate.
            while (frame >= (emitted + 1) * step) {
                emit(mean)
                emitted += 1
            }
            sum = 0f
            count = 0
        }
    }
}
