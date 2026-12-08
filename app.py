import os
import time
from pathlib import Path

import requests
from flask import Flask, jsonify, request, send_from_directory

BASE_DIR = Path(__file__).resolve().parent
app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024  # 8 MB upload limit

TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN")
TELEGRAM_CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID")

COOLDOWN_SECONDS = 10
_last_alert_time = 0.0


@app.get("/")
def home():
    return send_from_directory(BASE_DIR, "index.html")


@app.get("/<path:filename>")
def frontend_files(filename):
    # Only expose the two frontend assets required by index.html.
    if filename not in {"script.js", "style.css"}:
        return jsonify({"error": "Not found"}), 404
    return send_from_directory(BASE_DIR, filename)


@app.get("/health")
def health():
    return jsonify({"status": "ok"}), 200


def telegram_post(method, *, data, photo=None):
    if not TELEGRAM_BOT_TOKEN or not TELEGRAM_CHAT_ID:
        raise RuntimeError("Telegram credentials are not configured on the server")

    url = f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/{method}"
    files = None
    if photo is not None:
        files = {
            "photo": (
                photo.filename or "capture.png",
                photo.stream,
                photo.mimetype or "image/png",
            )
        }

    response = requests.post(url, data=data, files=files, timeout=25)
    response.raise_for_status()
    result = response.json()
    if not result.get("ok"):
        raise RuntimeError("Telegram rejected the alert request")
    return result


@app.post("/send-alert")
def send_alert():
    global _last_alert_time

    now = time.time()
    if now - _last_alert_time < COOLDOWN_SECONDS:
        return jsonify({
            "status": "error",
            "message": "Alert cooldown active. Please try again shortly."
        }), 429

    message = (request.form.get("message") or "Object detected!").strip()[:800]
    latitude = request.form.get("latitude")
    longitude = request.form.get("longitude")
    photo = request.files.get("photo")

    location_data = None
    if latitude and longitude:
        try:
            lat = float(latitude)
            lon = float(longitude)
            if -90 <= lat <= 90 and -180 <= lon <= 180:
                location_data = {"latitude": lat, "longitude": lon}
        except (TypeError, ValueError):
            location_data = None

    try:
        telegram_post(
            "sendMessage",
            data={"chat_id": TELEGRAM_CHAT_ID, "text": message},
        )

        if photo and photo.filename:
            telegram_post(
                "sendPhoto",
                data={
                    "chat_id": TELEGRAM_CHAT_ID,
                    "caption": "Object detected — captured image",
                },
                photo=photo,
            )

        if location_data:
            telegram_post(
                "sendLocation",
                data={"chat_id": TELEGRAM_CHAT_ID, **location_data},
            )

        _last_alert_time = now
        return jsonify({"status": "success", "message": "Alert sent!"}), 200

    except RuntimeError as exc:
        app.logger.error("Telegram alert configuration error: %s", exc)
        return jsonify({
            "status": "error",
            "message": "Telegram alerts are not configured. Add the required server environment variables."
        }), 503
    except requests.RequestException:
        app.logger.exception("Telegram API request failed")
        return jsonify({
            "status": "error",
            "message": "Telegram could not receive the alert. Please try again later."
        }), 502


@app.errorhandler(413)
def request_too_large(_error):
    return jsonify({"status": "error", "message": "Uploaded image exceeds the 8 MB limit."}), 413


if __name__ == "__main__":
    app.run(
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "10000")),
        debug=False,
    )
