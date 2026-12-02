// play-pcm — Reprodutor nativo CoreAudio (AVAudioEngine + AVAudioPlayerNode)
// para streaming contínuo de PCM s16le mono via stdin, com suporte a pausas
// arbitrárias entre falas (sem drift de clock do ffplay) e velocidade (TimePitch).
// Compilar: swiftc -O services/play-pcm.swift -o services/play-pcm
// Uso: play-pcm [--rate 24000] [--speed 1.25]
import Foundation
import AVFoundation

var sampleRate: Double = 24000.0
var speed: Float = 1.0
let args = CommandLine.arguments
var i = 1
while i < args.count {
    if args[i] == "--rate" && i + 1 < args.count {
        i += 1
        if let r = Double(args[i]), r > 0 { sampleRate = r }
    } else if args[i] == "--speed" && i + 1 < args.count {
        i += 1
        if let s = Float(args[i]), s > 0 { speed = s }
    }
    i += 1
}

guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false) else {
    fputs("[play-pcm] formato inválido\n", stderr)
    exit(1)
}

let engine = AVAudioEngine()
let player = AVAudioPlayerNode()
let timePitch = AVAudioUnitTimePitch()
timePitch.rate = speed

engine.attach(player)
if abs(speed - 1.0) > 0.001 {
    engine.attach(timePitch)
    engine.connect(player, to: timePitch, format: format)
    engine.connect(timePitch, to: engine.mainMixerNode, format: format)
} else {
    engine.connect(player, to: engine.mainMixerNode, format: format)
}

do {
    engine.prepare()
    try engine.start()
    player.play()
} catch {
    fputs("[play-pcm] erro ao iniciar AVAudioEngine: \(error.localizedDescription)\n", stderr)
    exit(1)
}

signal(SIGTERM) { _ in exit(0) }
signal(SIGINT) { _ in exit(0) }

let pendingGroup = DispatchGroup()
var leftover: UInt8? = nil
let stdinFd = FileHandle.standardInput.fileDescriptor
let bufSize = 8192
var rawBuf = [UInt8](repeating: 0, count: bufSize)

while true {
    let n = Darwin.read(stdinFd, &rawBuf, bufSize)
    if n <= 0 {
        break
    }
    var bytes = Array(rawBuf[0..<n])
    if let prev = leftover {
        bytes.insert(prev, at: 0)
        leftover = nil
    }
    if bytes.count % 2 != 0 {
        leftover = bytes.removeLast()
    }
    let frameCount = bytes.count / 2
    if frameCount == 0 { continue }

    guard let pcmBuf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameCount)),
          let ch0 = pcmBuf.floatChannelData?[0] else {
        continue
    }
    pcmBuf.frameLength = AVAudioFrameCount(frameCount)
    bytes.withUnsafeBytes { raw in
        let src = raw.bindMemory(to: Int16.self)
        for idx in 0..<frameCount {
            ch0[idx] = Float(Int16(littleEndian: src[idx])) / 32768.0
        }
    }

    pendingGroup.enter()
    player.scheduleBuffer(pcmBuf) {
        pendingGroup.leave()
    }
}

pendingGroup.wait()
Thread.sleep(forTimeInterval: 0.05)
player.stop()
engine.stop()
