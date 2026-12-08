import os
import time
from pathlib import Path

import requests
from flask import Flask, jsonify, request, send_from_directory

BASE_DIR = Path(__file__).resolve().parent
app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024  # 8 MB upload limit

TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
TELEGRAM_CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "").strip()

COOLDOWN_SECONDS = 10
_last_alert_time = 0.0


@app.get("/")
def home():
    return send_from_directory(BASE_DIR, "index.html")


@app.get("/<path:filename>")
def frontend_files(filename):
    # Only expose the frontend assets required by index.html.
    if filename not in {"script.js", "style.css"}:
        return jsonify({"error": "Not found"}), 404
    return send_from_directory(BASE_DIR, filename)


@app.get("/health")
def health():
    return jsonify({"status": "ok"}), 200


def telegram_post(method, *, data, photo=None):
    if not TELEGRAM_BOT_TOKEN or not TELEGRAM_CHAT_ID:
        raise RuntimeError("Telegram bot token or chat ID is not configured")

    # The bot token is part of the API URL. Never log this URL.
    url = f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/{method}"
    payload = {**data, "chat_id": TELEGRAM_CHAT_ID}
    files = None

    if photo is not None:
        photo.stream.seek(0)
        files = {
            "photo": (
                photo.filename or "capture.png",
                photo.stream,
                photo.mimetype or "image/jpeg",
            )
        }

    response = requests.post(url, data=payload, files=files, timeout=25)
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

    if not TELEGRAM_BOT_TOKEN or not TELEGRAM_CHAT_ID:
        return jsonify({
            "status": "error",
            "message": "Configure TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Render."
        }), 503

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
        telegram_post("sendMessage", data={"text": message})

        if photo and photo.filename:
            telegram_post(
                "sendPhoto",
                data={"caption": "Object detected — captured image"},
                photo=photo,
            )

        if location_data:
            telegram_post("sendLocation", data=location_data)

        _last_alert_time = now
        return jsonify({
            "status": "success",
            "message": "Alert sent to the configured Telegram chat!"
        }), 200

    except RuntimeError as exc:
        app.logger.warning("Telegram configuration error: %s", str(exc)[:160])
        return jsonify({
            "status": "error",
            "message": "Telegram is not configured correctly. Check the bot token and chat ID."
        }), 503

    except requests.HTTPError as exc:
        # Log only Telegram's response status/description, never the request URL.
        status_code = exc.response.status_code if exc.response is not None else 0
        try:
            description = (
                exc.response.json().get("description") or ""
            ) if exc.response is not None else ""
        except ValueError:
            description = ""
        safe_detail = f"Telegram API HTTP {status_code}: {description or 'request rejected'}"
        app.logger.warning("%s", safe_detail[:240])
        return jsonify({
            "status": "error",
            "message": safe_detail
        }), 502

    except requests.RequestException as exc:
        app.logger.warning("Telegram network error: %s", type(exc).__name__)
        return jsonify({
            "status": "error",
            "message": "Could not connect to Telegram. Please try again."
        }), 502


@app.errorhandler(413)
def request_too_large(_error):
    return jsonify({
        "status": "error",
        "message": "Uploaded image exceeds the 8 MB limit."
    }), 413


if __name__ == "__main__":
    app.run(
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "10000")),
        debug=False,
    )
