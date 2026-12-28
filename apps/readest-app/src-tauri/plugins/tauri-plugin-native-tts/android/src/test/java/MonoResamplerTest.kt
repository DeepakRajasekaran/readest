package com.readest.native_tts

import org.junit.Assert.assertEquals
import org.junit.Test

class MonoResamplerTest {
    private fun resample(inputRate: Int, channels: Int, input: FloatArray, split: Int): List<Float> {
        val out = mutableListOf<Float>()
        val resampler = MonoResampler(inputRate, channels, 16_000) { out.add(it) }
        val frames = input.size / channels
        resampler.add(split) { input[it] }
        resampler.add(frames - split) { input[split * channels + it] }
        return out
    }

    @Test
    fun keepsTheLengthAtAnyRate() {
        for (rate in listOf(8_000, 11_025, 16_000, 22_050, 24_000, 44_100, 48_000)) {
            val out = resample(rate, 1, FloatArray(rate * 10), 777)
            assertEquals("$rate Hz", 160_000.0, out.size.toDouble(), 2.0)
        }
    }

    @Test
    fun mixesTheChannelsAndAveragesTheSamples() {
        val stereo = floatArrayOf(1f, 0f, 1f, 0f, 0.5f, 0.5f, 0f, 0f, 0f, 0f, -1f, -0.5f)
        assertEquals(listOf(0.5f, -0.25f), resample(48_000, 2, stereo, 2))
    }
}
