package com.readest.native_tts

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder

private const val OUTPUT_RATE = 16_000
private const val WAV_HEADER_BYTES = 44
private const val TIMEOUT_US = 10_000L
/** More than a frame of MP3, which is 26 ms at 44.1 kHz and at most 72. */
private const val FRAME_US = 75_000L

/** Cuts spans out of audio files as 16 kHz mono WAV, which whisper-cli reads. */
internal class AudioSpanCutter {
    private var path: String? = null
    private var extractor: MediaExtractor? = null

    @Synchronized
    fun cut(audioPath: String, begin: Double, end: Double, wav: File) {
        val beginUs = (begin * 1_000_000).toLong()
        val source = openAt(audioPath, beginUs)
        val pcm = ByteBuffer
            .allocate(WAV_HEADER_BYTES + ((end - begin) * OUTPUT_RATE).toInt() * 2)
            .order(ByteOrder.LITTLE_ENDIAN)
        pcm.position(WAV_HEADER_BYTES)
        try {
            // A file can be shorter than it says: nothing is heard past its end.
            if (source.sampleTime >= 0) decode(source, beginUs, (end * 1_000_000).toLong(), pcm)
        } catch (e: Exception) {
            close()
            throw e
        }
        val dataBytes = pcm.position() - WAV_HEADER_BYTES
        pcm.position(0)
        pcm.put("RIFF".toByteArray()).putInt(36 + dataBytes).put("WAVEfmt ".toByteArray())
        pcm.putInt(16).putShort(1).putShort(1).putInt(OUTPUT_RATE).putInt(OUTPUT_RATE * 2)
        pcm.putShort(2).putShort(16).put("data".toByteArray()).putInt(dataBytes)
        wav.outputStream().use { it.write(pcm.array(), 0, WAV_HEADER_BYTES + dataBytes) }
    }

    /**
     * An extractor whose next sample is at `beginUs`, or within a frame. Where
     * a seek lands in an MP3 of variable bitrate is a guess, and all the times
     * after it are off by as much, so MP3 is read up to there. Spans mostly
     * follow each other: the extractor is kept to go on from.
     */
    private fun openAt(audioPath: String, beginUs: Long): MediaExtractor {
        val kept = extractor?.takeIf { path == audioPath && it.sampleTime in 0..beginUs + FRAME_US }
        val source = kept ?: open(audioPath)
        val mime = source.getTrackFormat(source.sampleTrackIndex).getString(MediaFormat.KEY_MIME)
        if (mime == MediaFormat.MIMETYPE_AUDIO_MPEG) {
            while (source.sampleTime in 0 until beginUs) source.advance()
        } else {
            source.seekTo(beginUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
        }
        return source
    }

    private fun open(audioPath: String): MediaExtractor {
        close()
        val source = MediaExtractor()
        try {
            source.setDataSource(audioPath)
            val track = (0 until source.trackCount).firstOrNull {
                source.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
            } ?: throw IOException("No audio in this file")
            source.selectTrack(track)
        } catch (e: Exception) {
            source.release()
            throw e
        }
        path = audioPath
        extractor = source
        return source
    }

    private fun close() {
        extractor?.release()
        extractor = null
        path = null
    }

    /** Fills `pcm` with what is heard from `beginUs`, and leaves the extractor at `endUs`. */
    private fun decode(
        source: MediaExtractor,
        beginUs: Long,
        endUs: Long,
        pcm: ByteBuffer,
    ) {
        val format = source.getTrackFormat(source.sampleTrackIndex)
        val codec = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME)!!)
        try {
            codec.configure(format, null, null, 0)
            codec.start()
            val info = MediaCodec.BufferInfo()
            var output = codec.outputFormat
            var resampler: MonoResampler? = null
            var isInputDone = false
            while (pcm.hasRemaining()) {
                // All it takes at once: one by one, most of the time is spent waiting.
                while (!isInputDone) {
                    val index = codec.dequeueInputBuffer(0)
                    if (index < 0) break
                    val input = codec.getInputBuffer(index)!!
                    val size = if (source.sampleTime < endUs) source.readSampleData(input, 0) else -1
                    isInputDone = size < 0
                    codec.queueInputBuffer(
                        index,
                        0,
                        maxOf(size, 0),
                        maxOf(source.sampleTime, 0),
                        if (isInputDone) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0,
                    )
                    if (!isInputDone) source.advance()
                }
                val index = codec.dequeueOutputBuffer(info, TIMEOUT_US)
                if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    output = codec.outputFormat
                    resampler = null
                }
                if (index < 0) continue
                if (info.size > 0) {
                    val rate = output.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    val channels = output.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    val isFloat = output.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
                        output.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
                    val data = codec.getOutputBuffer(index)!!
                    data.position(info.offset).limit(info.offset + info.size)
                    val samples = data.slice().order(ByteOrder.nativeOrder())
                    val frames = info.size / channels / (if (isFloat) 4 else 2)
                    val early = (beginUs - info.presentationTimeUs) * rate / 1_000_000
                    val skipped = early.coerceIn(0, frames.toLong()).toInt()
                    val target = resampler ?: MonoResampler(rate, channels, OUTPUT_RATE) {
                        if (pcm.hasRemaining()) {
                            pcm.putShort((it.coerceIn(-1f, 1f) * Short.MAX_VALUE).toInt().toShort())
                        }
                    }.also { resampler = it }
                    val first = skipped * channels
                    if (isFloat) {
                        val floats = samples.asFloatBuffer()
                        target.add(frames - skipped) { floats.get(first + it) }
                    } else {
                        val shorts = samples.asShortBuffer()
                        target.add(frames - skipped) { shorts.get(first + it) / 32768f }
                    }
                }
                codec.releaseOutputBuffer(index, false)
                if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
            }
        } finally {
            codec.release()
        }
    }
}
