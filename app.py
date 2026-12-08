import os
import time
from pathlib import Path

import requests
from flask import Flask, jsonify, request, send_from_directory

BASE_DIR = Path(__file__).resolve().parent
app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024  # 8 MB upload limit

TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()

# Add multiple recipient IDs in Render as a comma-separated value:
# TELEGRAM_CHAT_IDS=111111111,222222222
# The singular variable remains supported for backward compatibility.
_raw_chat_ids = os.environ.get("TELEGRAM_CHAT_IDS", "")
if not _raw_chat_ids:
    _raw_chat_ids = os.environ.get("TELEGRAM_CHAT_ID", "")

TELEGRAM_CHAT_IDS = list(dict.fromkeys(
    chat_id.strip()
    for chat_id in _raw_chat_ids.split(",")
    if chat_id.strip()
))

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


def telegram_post(method, *, chat_id, data, photo=None):
    if not TELEGRAM_BOT_TOKEN:
        raise RuntimeError("Telegram bot token is not configured")

    url = f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/{method}"
    payload = {**data, "chat_id": chat_id}
    files = None

    if photo is not None:
        # The same uploaded image is sent separately to each recipient.
        photo.stream.seek(0)
        files = {
            "photo": (
                photo.filename or "capture.png",
                photo.stream,
                photo.mimetype or "image/png",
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

    if not TELEGRAM_BOT_TOKEN or not TELEGRAM_CHAT_IDS:
        return jsonify({
            "status": "error",
            "message": "Telegram alerts are not configured. Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_IDS in Render."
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

    delivered = 0
    failed = 0
    failure_reasons = []

    # Process recipients independently so one invalid/unreachable chat does
    # not prevent the other recipient from receiving the alert.
    for chat_id in TELEGRAM_CHAT_IDS:
        try:
            telegram_post(
                "sendMessage",
                chat_id=chat_id,
                data={"text": message},
            )

            if photo and photo.filename:
                telegram_post(
                    "sendPhoto",
                    chat_id=chat_id,
                    data={"caption": "Object detected — captured image"},
                    photo=photo,
                )

            if location_data:
                telegram_post(
                    "sendLocation",
                    chat_id=chat_id,
                    data=location_data,
                )

            delivered += 1

        except RuntimeError as exc:
            app.logger.warning("Telegram configuration error: %s", str(exc)[:160])
            failure_reasons.append(str(exc)[:160])
            failed += 1
        except requests.HTTPError as exc:
            # Log only Telegram's response status/description, never the request URL
            # because the URL contains the bot token.
            status_code = exc.response.status_code if exc.response is not None else 0
            try:
                description = (exc.response.json().get("description") or "") if exc.response is not None else ""
            except ValueError:
                description = ""
            safe_detail = f"Telegram API HTTP {status_code}: {description or 'request rejected'}"
            app.logger.warning("%s", safe_detail[:240])
            failure_reasons.append(safe_detail[:240])
            failed += 1
        except requests.RequestException as exc:
            safe_detail = f"Telegram network error: {type(exc).__name__}"
            app.logger.warning("%s", safe_detail)
            failure_reasons.append(safe_detail)
            failed += 1

    if delivered:
        _last_alert_time = now

    if failed and delivered:
        return jsonify({
            "status": "partial",
            "message": "Alert delivered to some recipients; check Telegram chat permissions and IDs.",
            "delivered": delivered,
            "failed": failed,
        }), 207

    if failed:
        return jsonify({
            "status": "error",
            "message": "Telegram could not deliver the alert. Check the bot token and chat IDs."
        }), 502

    return jsonify({
        "status": "success",
        "message": "Alert sent to all configured recipients!",
        "delivered": delivered,
    }), 200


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
