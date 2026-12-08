const video = document.getElementById("video");
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");

let model = null;
let isDetecting = false;
let voiceAlertPlaying = false;
let lastAlertSentAt = 0;

const WARNING_DISTANCE = 0.8; // Estimated threshold; camera calibration affects accuracy.
const FOCAL_LENGTH = 800;
const ALERT_COOLDOWN_MS = 12000;
const KNOWN_WIDTH = {
    person: 0.5,
    car: 1.8,
    bus: 2.5,
    motorcycle: 1.2,
    truck: 2.8
};

// The browser camera and location APIs require a secure context (HTTPS in deployment).
async function startVideo() {
    if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Camera access is unavailable. Open this site using HTTPS.");
    }

    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: "environment" } },
            audio: false
        });
    } catch (error) {
        console.warn("Back camera unavailable; trying the default camera.", error);
        stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false
        });
    }

    video.srcObject = stream;
    await new Promise((resolve) => {
        if (video.readyState >= 1) return resolve();
        video.onloadedmetadata = resolve;
    });
    await video.play();
}

async function loadModel() {
    if (!model) {
        model = await cocoSsd.load();
        console.log("COCO-SSD model loaded.");
    }
}

function estimateDistance(bboxWidth, objectType) {
    if (!KNOWN_WIDTH[objectType] || bboxWidth <= 0) return Infinity;
    return (KNOWN_WIDTH[objectType] * FOCAL_LENGTH) / bboxWidth;
}

function playVoiceAlert(message) {
    if (!voiceAlertPlaying && "speechSynthesis" in window) {
        voiceAlertPlaying = true;
        const speech = new SpeechSynthesisUtterance(message);
        speech.onend = () => { voiceAlertPlaying = false; };
        speech.onerror = () => { voiceAlertPlaying = false; };
        window.speechSynthesis.speak(speech);
    }
}

function drawBoundingBox(x, y, width, height, text, color = "red") {
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.strokeRect(x, y, width, height);

    ctx.font = "16px Arial";
    const textWidth = ctx.measureText(text).width + 10;
    ctx.fillStyle = color;
    ctx.fillRect(x, Math.max(0, y - 22), textWidth, 22);
    ctx.fillStyle = "white";
    ctx.fillText(text, x + 5, Math.max(16, y - 6));
}

function getCurrentLocation() {
    return new Promise((resolve) => {
        if (!navigator.geolocation) return resolve(null);

        navigator.geolocation.getCurrentPosition(
            ({ coords }) => resolve({
                latitude: coords.latitude,
                longitude: coords.longitude
            }),
            (error) => {
                console.warn("Location unavailable; sending alert without coordinates.", error);
                resolve(null);
            },
            { enableHighAccuracy: true, timeout: 8000, maximumAge: 10000 }
        );
    });
}

async function capturePhotoAndSendAlert(objectType, distance) {
    const now = Date.now();
    if (now - lastAlertSentAt < ALERT_COOLDOWN_MS) return;
    lastAlertSentAt = now; // Prevent a request on every camera frame.

    try {
        const location = await getCurrentLocation();
        const imageBlob = await new Promise((resolve) => {
            canvas.toBlob(resolve, "image/jpeg", 0.85);
        });
        if (!imageBlob) throw new Error("Could not capture the camera image.");

        const formData = new FormData();
        formData.append(
            "message",
            `ALERT: ${objectType} detected nearby. Estimated distance: ${distance.toFixed(2)} m.`
        );
        if (location) {
            formData.append("latitude", String(location.latitude));
            formData.append("longitude", String(location.longitude));
        }
        formData.append("photo", imageBlob, "detected_object.jpg");

        const response = await fetch("/send-alert", {
            method: "POST",
            body: formData
        });
        const result = await response.json().catch(() => ({}));

        if (!response.ok) {
            console.error("Alert request failed:", result.message || response.statusText);
            return;
        }
        console.log("Telegram alert sent.");
    } catch (error) {
        console.error("Could not send alert:", error);
    }
}

async function detectObjects() {
    if (!isDetecting) return;

    try {
        if (!video.videoWidth || !video.videoHeight) {
            if (isDetecting) requestAnimationFrame(detectObjects);
            return;
        }

        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

        const predictions = await model.detect(video);
        for (const prediction of predictions) {
            const [x, y, width, height] = prediction.bbox;
            const label = prediction.class.toLowerCase();
            const distance = estimateDistance(width, label);
            const isTooClose = distance < WARNING_DISTANCE;

            drawBoundingBox(
                x,
                y,
                width,
                height,
                Number.isFinite(distance)
                    ? `${label} - ${distance.toFixed(2)}m`
                    : label,
                isTooClose ? "red" : "green"
            );

            if (isTooClose) {
                playVoiceAlert(`Warning! ${label} too close!`);
                capturePhotoAndSendAlert(label, distance);
            }
        }
    } catch (error) {
        console.error("Detection error:", error);
        stopDetection();
        alert("Detection stopped because of an error. Check the browser console.");
        return;
    }

    if (isDetecting) requestAnimationFrame(detectObjects);
}

function stopDetection() {
    isDetecting = false;
    const stream = video.srcObject;
    if (stream) stream.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    voiceAlertPlaying = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    startBtn.disabled = false;
    stopBtn.disabled = true;
}

startBtn.addEventListener("click", async () => {
    if (isDetecting) return;

    startBtn.disabled = true;
    try {
        await startVideo();
        await loadModel();
        isDetecting = true;
        stopBtn.disabled = false;
        detectObjects();
    } catch (error) {
        console.error("Unable to start detection:", error);
        stopDetection();
        alert(error.message || "Unable to start the camera or load the AI model.");
    }
});

stopBtn.addEventListener("click", stopDetection);
stopBtn.disabled = true;
