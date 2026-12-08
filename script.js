const video = document.getElementById("video");
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const statusElement = document.getElementById("status");

let model = null;
let isDetecting = false;
let voiceAlertPlaying = false;
let lastAlertSentAt = 0;

// This is a screen-size proximity heuristic, NOT a calibrated physical distance.
// An alert is raised when a relevant object's bounding box occupies this much
// of the camera frame width. Tune these ratios for the actual camera/view.
const ALERT_WIDTH_RATIOS = {
    person: 0.20,
    bicycle: 0.24,
    car: 0.35,
    motorcycle: 0.25,
    bus: 0.35,
    truck: 0.35
};
const ALERT_CONFIDENCE = 0.55;
const ALERT_COOLDOWN_MS = 12000;

function setStatus(message, type = "info") {
    if (!statusElement) return;
    statusElement.textContent = message;
    statusElement.dataset.state = type;
}

// Camera access and browser geolocation require a secure context (HTTPS in deployment).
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
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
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
        setStatus("Loading the COCO-SSD object detection model…");
        model = await cocoSsd.load();
        console.log("COCO-SSD model loaded.");
    }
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

async function capturePhotoAndSendAlert(objectType, widthRatio) {
    const now = Date.now();
    if (now - lastAlertSentAt < ALERT_COOLDOWN_MS) return;
    lastAlertSentAt = now;

    setStatus(`Potentially close ${objectType} detected. Sending Telegram alert…`, "warning");

    try {
        const location = await getCurrentLocation();
        const imageBlob = await new Promise((resolve) => {
            canvas.toBlob(resolve, "image/jpeg", 0.85);
        });
        if (!imageBlob) throw new Error("Could not capture the camera image.");

        const formData = new FormData();
        formData.append(
            "message",
            `Potential collision warning: ${objectType} occupies ${Math.round(widthRatio * 100)}% of the camera frame width.`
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
            const reason = result.message || `Server returned HTTP ${response.status}`;
            const details = Array.isArray(result.details) ? result.details.join(" | ") : "";
            setStatus(`Telegram alert failed: ${reason} ${details}`, "error");
            console.error("Alert request failed:", reason);
            return;
        }

        setStatus(result.message || "Telegram alert sent successfully.", "success");
        console.log("Telegram alert response:", result);
    } catch (error) {
        setStatus(`Could not send alert: ${error.message}`, "error");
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
        let relevantObjectSeen = false;

        for (const prediction of predictions) {
            if (prediction.score < ALERT_CONFIDENCE) continue;

            const [x, y, width, height] = prediction.bbox;
            const label = prediction.class.toLowerCase();
            const warningRatio = ALERT_WIDTH_RATIOS[label];
            const widthRatio = width / video.videoWidth;
            const isPotentiallyClose = warningRatio !== undefined && widthRatio >= warningRatio;

            if (warningRatio !== undefined) relevantObjectSeen = true;

            const displayText = warningRatio === undefined
                ? label
                : `${label} - ${Math.round(widthRatio * 100)}% frame`;

            drawBoundingBox(
                x,
                y,
                width,
                height,
                displayText,
                isPotentiallyClose ? "red" : "green"
            );

            if (isPotentiallyClose) {
                playVoiceAlert(`Warning! ${label} is close!`);
                capturePhotoAndSendAlert(label, widthRatio);
            }
        }

        if (!relevantObjectSeen && statusElement?.dataset.state !== "error") {
            setStatus("Detection running. Watching for people, bicycles, cars, motorcycles, buses and trucks.");
        }
    } catch (error) {
        console.error("Detection error:", error);
        stopDetection();
        setStatus(`Detection stopped: ${error.message}`, "error");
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
    setStatus("Detection stopped.");
}

startBtn.addEventListener("click", async () => {
    if (isDetecting) return;

    startBtn.disabled = true;
    setStatus("Requesting camera access…");
    try {
        await startVideo();
        await loadModel();
        isDetecting = true;
        stopBtn.disabled = false;
        setStatus("Detection running. Move an object closer to test the proximity alert.", "success");
        detectObjects();
    } catch (error) {
        console.error("Unable to start detection:", error);
        stopDetection();
        setStatus(`Unable to start detection: ${error.message}`, "error");
        alert(error.message || "Unable to start the camera or load the AI model.");
    }
});

stopBtn.addEventListener("click", stopDetection);
stopBtn.disabled = true;
