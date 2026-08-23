const { relayToUser, getBusyInfo, } = require("../utils/call-helper");


// ============================================================
// PHASE SCREEN SHARING SIGNALING
// 1-to-1 active calls only
//
// IMPORTANT:
//
// This backend does NOT carry:
// - screen video
// - microphone audio
// - movie/tab audio
//
// Those travel directly through WebRTC.
//
// Browser/frontend responsibilities:
// videoSender.replaceTrack(screenVideoTrack)
//
// optional:
// microphone + shared/tab audio mixing
//
// The backend only notifies the other peer that:
//
// - screen sharing started
// - screen sharing stopped

// ============================================================
// CHECK SAME ACTIVE 1:1 CALL

function sameActiveSession( userA, userB) {

    const a = getBusyInfo(userA);
    const b = getBusyInfo(userB);

    return (
        !!a && !!b && a.type === "1:1" && b.type === "1:1" && a.id === b.id
    );
}

// ============================================================
// REGISTER SCREEN SHARE HANDLERS

function registerScreenShareHandlers(
    io,
    socket
) {

    const me = socket.user.phone_number;

    // ========================================================
    // START SCREEN SHARE
    // includeAudio:
    // false -> screen + normal microphone
    // true  -> screen may also contain tab/system audio
    //
    // Actual audio/video is still handled by WebRTC.

    socket.on("startScreenShare", ({
        to,
        includeAudio = false,
    }) => {

        if (!to) {
            return socket.emit("errorEvent", { error: "to is required", });
        }

        if (to === me) {
            return socket.emit("errorEvent", { error: "You cannot share screen with yourself", });
        }


        if (
            !sameActiveSession(
                me,
                to
            )
        ) {
            return socket.emit("errorEvent", { error: "No active call with this user", });
        }

        relayToUser(
            io,
            me,
            to,
            "startScreenShare",
            { includeAudio: !!includeAudio, }
        );
    }
    );

    // ========================================================
    // STOP SCREEN SHARE

    socket.on("stopScreenShare", ({ to }) => {

        if (!to) {
            return socket.emit("errorEvent", { error: "to is required", });
        }

        if (
            !sameActiveSession(
                me,
                to
            )
        ) {
            return socket.emit("errorEvent", { error: "No active call with this user", });
        }

        relayToUser(
            io,
            me,
            to,
            "stopScreenShare",
            {}
        );
    }
    );
}

module.exports = registerScreenShareHandlers;