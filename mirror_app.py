"""
Зеркало веб-приложения для мониторинга приборов 2ТРМ0
Получает данные с удалённого сервера через HTTP
"""
import asyncio
import json
import logging
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Any

import aiohttp
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.staticfiles import StaticFiles
from fastapi.responses import HTMLResponse, FileResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel


# Модели данных
class DeviceData(BaseModel):
    """Модель данных от прибора"""
    timestamp: str
    client_id: int
    temperature: Optional[float] = None
    pressure: Optional[float] = None
    success: bool = True
    error: Optional[str] = None


class DeviceStatus(BaseModel):
    """Модель статуса прибора"""
    client_id: int
    name: Optional[str] = None
    connected: bool = False
    last_seen: Optional[str] = None
    last_data: Optional[Dict] = None
    data_count: int = 0


# Глобальные переменные
REMOTE_SERVER = "http://185.53.232.161:8881"  # Адрес удалённого сервера
UPDATE_INTERVAL = 600  # Интервал обновления данных (секунды)

devices_status: Dict[int, DeviceStatus] = {}
websocket_connections: List[WebSocket] = []
device_last_data: Dict[int, DeviceData] = {}
logger = logging.getLogger("mirror-monitor")

# Настройка логирования
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[logging.StreamHandler()]
)

app = FastAPI(
    title="GSM Monitor Mirror",
    description="Зеркало приложения для мониторинга приборов 2ТРМ0",
    version="1.0.0"
)

# Настройка CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Монтирование статических файлов
app.mount("/static", StaticFiles(directory="static"), name="static")


async def fetch_from_remote(endpoint: str) -> Optional[Dict]:
    """Получение данных с удалённого сервера"""
    url = f"{REMOTE_SERVER}{endpoint}"
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(url, timeout=10) as response:
                if response.status == 200:
                    return await response.json()
                else:
                    logger.error(f"Ошибка при запросе {url}: статус {response.status}")
                    return None
    except asyncio.TimeoutError:
        logger.error(f"Таймаут при запросе {url}")
        return None
    except Exception as e:
        logger.error(f"Ошибка при запросе {url}: {e}")
        return None


async def update_devices_data():
    """Периодическое обновление данных с удалённого сервера"""
    logger.info(f"🔄 Запущено обновление данных каждые {UPDATE_INTERVAL} секунд")

    while True:
        try:
            # Получаем список всех устройств
            result = await fetch_from_remote("/api/devices")

            if result and result.get('success'):
                data = result.get('data', {})
                devices = data.get('devices', [])

                # Обновляем локальное хранилище
                for device in devices:
                    client_id = device.get('client_id')
                    if client_id is not None:
                        devices_status[client_id] = DeviceStatus(**device)

                        # Сохраняем последние данные
                        if device.get('last_data'):
                            try:
                                device_last_data[client_id] = DeviceData(**device['last_data'])
                            except Exception as e:
                                logger.warning(f"Ошибка парсинга данных прибора {client_id}: {e}")

                # Отправляем обновления через WebSocket
                await broadcast_message("devices_update", {
                    "devices": devices,
                    "total": len(devices),
                    "connected": sum(1 for d in devices if d.get('connected', False))
                })

                logger.info(f"✅ Обновлено {len(devices)} приборов")
            else:
                logger.warning("⚠️ Не удалось получить данные с удалённого сервера")

            # Ждём до следующего обновления
            await asyncio.sleep(UPDATE_INTERVAL)

        except asyncio.CancelledError:
            logger.info("👋 Задача обновления остановлена")
            raise
        except Exception as e:
            logger.error(f"❌ Ошибка в update_devices_data: {e}")
            await asyncio.sleep(60)  # Пауза при ошибке


async def broadcast_message(message_type: str, data: Any):
    """Отправка сообщения всем подключенным WebSocket клиентам"""
    if not websocket_connections:
        return

    message = {
        "type": message_type,
        "data": data,
        "timestamp": datetime.now().isoformat()
    }

    disconnected = []
    for connection in websocket_connections:
        try:
            await connection.send_json(message)
        except:
            disconnected.append(connection)

    # Удаляем отключенные соединения
    for connection in disconnected:
        if connection in websocket_connections:
            websocket_connections.remove(connection)


@app.on_event("startup")
async def startup_event():
    """Запуск фоновых задач"""
    asyncio.create_task(update_devices_data())
    logger.info("🚀 Зеркало приложения запущено")


@app.on_event("shutdown")
async def shutdown_event():
    """Остановка приложения"""
    logger.info("👋 Зеркало приложения остановлено")


# Маршруты API
@app.get("/", response_class=HTMLResponse)
async def get_index():
    """Главная страница"""
    return FileResponse("static/index.html")


@app.get("/api/devices")
async def get_devices():
    """Получение списка всех приборов"""
    # Пробуем получить с удалённого сервера
    result = await fetch_from_remote("/api/devices")

    if result:
        return result

    # Если не удалось - возвращаем локальные данные
    return {
        "success": True,
        "data": {
            "devices": [status.dict() for status in devices_status.values()],
            "total": len(devices_status),
            "connected": sum(1 for s in devices_status.values() if s.connected)
        },
        "timestamp": datetime.now().isoformat(),
        "source": "cache"
    }


@app.get("/api/device/{client_id}")
async def get_device_data(client_id: int):
    """Получение данных конкретного прибора"""
    result = await fetch_from_remote(f"/api/device/{client_id}")

    if result:
        return result

    # Локальные данные
    if client_id not in device_last_data:
        raise HTTPException(status_code=404, detail="Прибор не найден или нет данных")

    return {
        "success": True,
        "data": {
            "client_id": client_id,
            "last_data": device_last_data[client_id].dict(),
            "status": devices_status.get(client_id).dict() if client_id in devices_status else None,
            "timestamp": datetime.now().isoformat()
        },
        "source": "cache"
    }


@app.get("/api/device/{client_id}/history")
async def get_device_history(client_id: int, limit: int = 100):
    """Получение истории данных прибора"""
    result = await fetch_from_remote(f"/api/device/{client_id}/history?limit={limit}")

    if result:
        return result

    raise HTTPException(
        status_code=503,
        detail="Удалённый сервер недоступен, исторические данные недоступны"
    )


@app.get("/api/data/latest")
async def get_latest_data():
    """Получение последних данных всех приборов"""
    result = await fetch_from_remote("/api/data/latest")

    if result:
        return result

    latest_data = []
    for client_id, data in device_last_data.items():
        latest_data.append(data.dict())

    return {
        "success": True,
        "data": latest_data,
        "count": len(latest_data),
        "timestamp": datetime.now().isoformat(),
        "source": "cache"
    }


@app.get("/api/config")
async def get_config_api():
    """Получение текущей конфигурации"""
    result = await fetch_from_remote("/api/config")

    if result:
        return result

    return {
        "success": True,
        "data": {
            "mirror_mode": True,
            "remote_server": REMOTE_SERVER,
            "update_interval": UPDATE_INTERVAL
        },
        "timestamp": datetime.now().isoformat()
    }


@app.get("/api/device/{client_id}/location")
async def get_device_location(client_id: int):
    """Получение информации о местоположении прибора"""
    result = await fetch_from_remote(f"/api/device/{client_id}/location")

    if result:
        return result

    raise HTTPException(status_code=404, detail="Координаты прибора не найдены")


@app.get("/api/devices/locations")
async def get_all_devices_locations():
    """Получение местоположений всех приборов"""
    result = await fetch_from_remote("/api/devices/locations")

    if result:
        return result

    return {
        "success": True,
        "data": [],
        "count": 0,
        "timestamp": datetime.now().isoformat()
    }


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    """WebSocket для реального времени"""
    try:
        await websocket.accept()
        websocket_connections.append(websocket)

        logger.info(f"🔌 Новое WebSocket подключение (всего: {len(websocket_connections)})")

        # Отправляем текущее состояние при подключении
        initial_data = {
            "devices": [status.dict() for status in devices_status.values()],
            "total_devices": len(devices_status),
            "connected_devices": sum(1 for s in devices_status.values() if s.connected),
            "mirror_mode": True,
            "remote_server": REMOTE_SERVER
        }

        await websocket.send_json({
            "type": "initial",
            "data": initial_data,
            "timestamp": datetime.now().isoformat()
        })

        # Отправляем последние данные всех приборов
        for client_id, data in device_last_data.items():
            await websocket.send_json({
                "type": "device_update",
                "data": {
                    "client_id": client_id,
                    "data": data.dict(),
                    "status": devices_status.get(client_id).dict() if client_id in devices_status else None
                },
                "timestamp": datetime.now().isoformat()
            })

        # Ожидаем сообщения от клиента
        while True:
            try:
                data = await websocket.receive_text()

                try:
                    command = json.loads(data)

                    if command.get("type") == "ping":
                        await websocket.send_json({
                            "type": "pong",
                            "timestamp": datetime.now().isoformat()
                        })

                    elif command.get("type") == "request_refresh":
                        # Принудительное обновление данных
                        result = await fetch_from_remote("/api/devices")
                        if result:
                            await websocket.send_json({
                                "type": "refresh_complete",
                                "data": result,
                                "timestamp": datetime.now().isoformat()
                            })

                except json.JSONDecodeError:
                    pass

            except WebSocketDisconnect:
                break
            except Exception as e:
                logger.error(f"❌ WebSocket ошибка: {e}")
                break

    except Exception as e:
        logger.error(f"❌ Ошибка WebSocket подключения: {e}")
    finally:
        if websocket in websocket_connections:
            websocket_connections.remove(websocket)
            logger.info(f"🔌 WebSocket отключен (осталось: {len(websocket_connections)})")


@app.get("/api/health")
async def health_check():
    """Проверка здоровья приложения"""
    # Проверяем доступность удалённого сервера
    remote_status = "online"
    try:
        result = await fetch_from_remote("/api/health")
        if not result:
            remote_status = "offline"
    except:
        remote_status = "offline"

    return {
        "status": "healthy",
        "mirror_mode": True,
        "remote_server": REMOTE_SERVER,
        "remote_status": remote_status,
        "version": "1.0.0",
        "timestamp": datetime.now().isoformat(),
        "metrics": {
            "devices_count": len(devices_status),
            "connected_devices": sum(1 for s in devices_status.values() if s.connected),
            "websocket_connections": len(websocket_connections),
            "last_data_count": len(device_last_data)
        }
    }


@app.get("/api/mirror/status")
async def mirror_status():
    """Статус зеркала"""
    return {
        "success": True,
        "data": {
            "mode": "mirror",
            "remote_server": REMOTE_SERVER,
            "update_interval": UPDATE_INTERVAL,
            "cached_devices": len(devices_status),
            "websocket_clients": len(websocket_connections),
            "last_update": datetime.now().isoformat()
        }
    }


if __name__ == "__main__":
    import uvicorn

    print("=" * 60)
    print("🔄 GSM Monitor Mirror (Зеркало)")
    print("=" * 60)
    print(f"🌐 Удалённый сервер: {REMOTE_SERVER}")
    print(f"⏱️ Интервал обновления: {UPDATE_INTERVAL} сек")
    print(f"📡 Локальный адрес: http://0.0.0.0:8882")
    print(f"🔌 WebSocket: ws://0.0.0.0:8882/ws")
    print("=" * 60)

    uvicorn.run(
        app,
        host="0.0.0.0",
        port=8882,
        log_level="info"
    )