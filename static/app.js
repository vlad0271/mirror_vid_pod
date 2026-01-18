/**
 * Упрощенное приложение для мониторинга приборов
 */
class SimpleGSMMonitor {
    constructor() {
        this.ws = null;
        this.config = null;
        this.devices = new Map();
        this.selectedDevice = null;
        this.selectedDeviceName = ''; // ДОБАВЛЕНО ДЛЯ ХРАНЕНИЯ ИМЕНИ ВЫБРАННОГО ПРИБОРА
        this.temperatureChart = null;
        this.pressureChart = null;

        // Для карты
        this.map = null;
        this.mapMarkers = new Map(); // хранит маркеры по deviceId

        this.initialize();
    }

    async initialize() {
        this.bindEvents();
        await this.loadConfig();
        this.connectWebSocket();
        this.initializeCharts();
        this.initializeMap(); // Инициализируем карту
        this.startClock();
        this.setupModal(); // НОВЫЙ МЕТОД ДЛЯ НАСТРОЙКИ МОДАЛЬНОГО ОКНА
    }

    bindEvents() {
        // Кнопки управления
        document.getElementById('refresh-devices').addEventListener('click', () => this.refreshDevices());


        // Настройки - ОТКРЫТИЕ МОДАЛЬНОГО ОКНА
        document.getElementById('settings-button').addEventListener('click', () => this.openSettingsModal());

        // Закрытие модального окна
        document.querySelector('.modal-close').addEventListener('click', () => this.closeSettingsModal());
        document.getElementById('close-modal').addEventListener('click', () => this.closeSettingsModal());

        // Клик вне модального окна для закрытия
        document.getElementById('settings-modal').addEventListener('click', (e) => {
            if (e.target === e.currentTarget) {
                this.closeSettingsModal();
            }
        });

        // Кнопки в модальном окне
        document.getElementById('save-config').addEventListener('click', () => this.saveConfig());
        document.getElementById('test-connection').addEventListener('click', () => this.testConnection());
    }

    async loadConfig() {
        try {
            const response = await fetch('/api/config');
            const result = await response.json();

            if (result.success) {
                this.config = result.data;
                // Также загружаем адреса приборов отдельно
                await this.loadDeviceLocations();
                this.updateConfigForm();
                this.updateUIFromConfig();
            }
        } catch (error) {
            this.showToast('Ошибка загрузки конфигурации', 'error');
        }
    }

    // НОВЫЙ МЕТОД: Загрузка информации о местоположениях
    async loadDeviceLocations() {
        try {
            const response = await fetch('/api/devices/locations');
            const result = await response.json();

            if (result.success) {
                // Преобразуем массив в объект для быстрого доступа по deviceId
                const locationsMap = {};
                result.data.forEach(device => {
                    locationsMap[device.client_id] = {
                        address: device.address,
                        lat: device.coordinates?.lat,
                        lng: device.coordinates?.lng
                    };
                });
                this.deviceLocations = locationsMap;
            }
        } catch (error) {
            console.warn('Не удалось загрузить информацию о местоположениях:', error);
            // Используем device_locations из конфигурации, если они есть
            if (this.config && this.config.device_locations) {
                this.deviceLocations = this.config.device_locations;
            }
        }
    }

    updateConfigForm() {
        if (!this.config || !this.config.external_server) return;

        const extConfig = this.config.external_server;
        document.getElementById('external-url').value = extConfig.url || '';
        document.getElementById('api-key').value = extConfig.api_key || '';
        document.getElementById('send-interval').value = Math.round((extConfig.send_interval || 3600) / 3600);
    }

    updateUIFromConfig() {
        if (!this.config || !this.config.data_polling) return;

        const interval = this.config.data_polling.interval || 300;
        const minutes = Math.round(interval / 60);
        document.getElementById('update-interval').textContent = `${minutes} мин`;
    }

    connectWebSocket() {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/ws`;

        this.ws = new WebSocket(wsUrl);
        this.updateConnectionStatus('connecting');

        this.ws.onopen = () => {
            this.updateConnectionStatus('online');
            this.showToast('Подключено к серверу', 'success');
        };

        this.ws.onclose = () => {
            this.updateConnectionStatus('offline');
            this.showToast('Потеряно соединение с сервером', 'warning');

            // Переподключение через 5 секунд
            setTimeout(() => this.connectWebSocket(), 5000);
        };

        this.ws.onerror = (error) => {
            console.error('WebSocket error:', error);
            this.updateConnectionStatus('error');
        };

        this.ws.onmessage = (event) => {
            try {
                const message = JSON.parse(event.data);
                this.handleWebSocketMessage(message);
            } catch (error) {
                console.error('Error parsing WebSocket message:', error);
            }
        };
    }

    handleWebSocketMessage(message) {
        const now = new Date();
        document.getElementById('last-update').textContent =
            `Обновлено: ${now.toLocaleTimeString()}`;

        switch (message.type) {
            case 'initial':
                this.handleInitialData(message.data);
                break;
            case 'device_update':
                this.handleDeviceUpdate(message.data);
                break;
            case 'device_disconnected':
                this.handleDeviceDisconnected(message.data);
                break;
            case 'config_updated':
                this.showToast('Конфигурация обновлена', 'info');
                this.loadConfig();
                break;
            case 'pong':
                // Ответ на ping
                break;
        }
    }

    handleInitialData(data) {
        // Обновляем статистику
        this.updateStats(data);

        // Сохраняем информацию о местоположениях из конфигурации
        if (data.config && data.config.device_locations) {
            this.deviceLocations = data.config.device_locations;
        } else if (data.device_locations) {
            this.deviceLocations = data.device_locations;
        }

        // Обновляем список приборов
        if (data.devices) {
            data.devices.forEach(device => {
                this.devices.set(device.client_id, device);
            });
            this.updateDevicesList();
        }

        // Инициализируем карту (если еще не инициализирована)
        if (!this.map && data.config && data.config.device_locations) {
            this.initializeMap();
        }

        // Обновляем маркеры на карте
        if (this.map) {
            this.updateMapMarkers();
        }
    }

    // ОБНОВЛЕННЫЙ МЕТОД: Добавляем обновление карты при обновлении данных прибора
    handleDeviceUpdate(data) {
        const deviceId = data.client_id;
        const deviceName = data.name || `Прибор #${deviceId}`;

        // Обновляем данные прибора
        this.devices.set(deviceId, data.status);

        // Добавляем имя в данные прибора
        if (!this.devices.get(deviceId).name && data.name) {
            this.devices.get(deviceId).name = data.name;
        }

        // Обновляем интерфейс
        this.updateDeviceCard(deviceId);
        this.updateStats();

        // Обновляем маркеры на карте
        this.updateMapMarkers();

        // Если это выбранный прибор, обновляем графики
        if (deviceId === this.selectedDevice) {
            // Обновляем имя в заголовках, если оно изменилось
            if (data.name && data.name !== this.selectedDeviceName) {
                this.selectedDeviceName = data.name;
                this.updateChartTitles(this.selectedDeviceName);
            }

            // Обновляем графики
            this.updateCharts(data.data);
        }
    }

    handleDeviceDisconnected(data) {
        const deviceId = data.client_id;
        if (this.devices.has(deviceId)) {
            const device = this.devices.get(deviceId);
            device.connected = false;
            this.devices.set(deviceId, device);
            this.updateDeviceCard(deviceId);
            this.updateStats();
        }
    }

    updateConnectionStatus(status) {
        const element = document.getElementById('connection-status');
        const dot = element.querySelector('.status-dot');
        const text = element.querySelector('.status-text');

        element.className = `status-indicator ${status}`;
        dot.className = 'status-dot';

        const statusConfig = {
            'online': { class: 'online', text: 'Подключено', dotClass: 'online' },
            'offline': { class: 'offline', text: 'Отключено', dotClass: 'offline' },
            'connecting': { class: 'connecting', text: 'Подключение...', dotClass: 'connecting' },
            'error': { class: 'error', text: 'Ошибка', dotClass: 'error' }
        };

        const config = statusConfig[status] || statusConfig.offline;
        dot.classList.add(config.dotClass);
        text.textContent = config.text;
    }

    updateStats(data) {
        const total = this.devices.size;
        const connected = Array.from(this.devices.values()).filter(d => d.connected).length;

        document.getElementById('total-devices').textContent = total;
        document.getElementById('connected-devices').textContent = connected;
    }

    // ОБНОВЛЕННЫЙ МЕТОД ОБНОВЛЕНИЯ СПИСКА ПРИБОРОВ
    updateDevicesList() {
        const container = document.getElementById('devices-list');
        if (!container) return;

        container.innerHTML = '';

        if (this.devices.size === 0) {
            container.innerHTML = `
                <div class="empty-state-compact">
                    <i class="fas fa-search"></i>
                    <p>Нет данных о приборах</p>
                </div>
            `;
            return;
        }

        // Сортируем приборы по ID
        const sortedDevices = Array.from(this.devices.entries())
            .sort(([idA], [idB]) => idA - idB);

        sortedDevices.forEach(([id, device]) => {
            const card = this.createDeviceCard(id, device);
            container.appendChild(card);
        });

        // Если есть выбранный прибор, подкрашиваем его
        if (this.selectedDevice) {
            this.highlightSelectedDevice(this.selectedDevice);
        }
    }



    // ОБНОВЛЕННЫЙ МЕТОД СОЗДАНИЯ КАРТОЧКИ ПРИБОРА (2 строки)
    createDeviceCard(deviceId, device) {
        const lastData = device.last_data;
        const temp = lastData?.temperature;
        const pressure = lastData?.pressure;
        const timestamp = lastData?.timestamp;

        // Форматируем время
        let timeStr = 'Нет данных';
        if (timestamp) {
            const time = new Date(timestamp);
            if (!isNaN(time.getTime())) {
                timeStr = time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            }
        }

        // Используем кастомное имя прибора или ID по умолчанию
        const deviceName = device.name || `Прибор #${deviceId}`;
        const card = document.createElement('div');
        card.className = `device-card-compact ${device.connected ? 'connected' : 'disconnected'}`;
        card.dataset.deviceId = deviceId;
        card.dataset.deviceName = deviceName;

        card.innerHTML = `
            <!-- Первая строка - название прибора -->
            <div class="device-header-compact">
                <div class="device-name-compact">
                    <i class="fas fa-microchip"></i>
                    <span title="${deviceName}">${deviceName}</span>
                </div>
                <div class="device-status-compact ${device.connected ? 'connected' : 'disconnected'}">
                    ${device.connected ? 'ON' : 'OFF'}
                </div>
            </div>

            <!-- Вторая строка - параметры -->
            <div class="device-data-compact">
                <div class="data-item-compact">
                    <div class="data-icon-compact">
                        <i class="fas fa-thermometer-half"></i>
                    </div>
                    <div class="data-value-compact ${(temp === undefined || temp === null) ? 'no-data' : ''}">
                        ${(temp !== undefined && temp !== null) ? `${temp.toFixed(1)}°C` : '--'}
                    </div>
                    <div class="data-label-compact">Темп.</div>
                </div>

                <div class="data-item-compact">
                    <div class="data-icon-compact">
                        <i class="fas fa-tachometer-alt"></i>
                    </div>
                    <div class="data-value-compact ${(pressure === undefined || pressure === null) ? 'no-data' : ''}">
                        ${(pressure !== undefined && pressure !== null) ? `${pressure.toFixed(0)}` : '--'}
                    </div>
                    <div class="data-label-compact">kPa</div>
                </div>

                <div class="data-item-compact">
                    <div class="data-icon-compact">
                        <i class="far fa-clock"></i>
                    </div>
                    <div class="data-value-compact">
                        ${timeStr}
                    </div>
                    <div class="data-label-compact">Время</div>
                </div>
            </div>
        `;

        // Добавляем обработчик клика
        card.addEventListener('click', () => {
            this.selectDevice(deviceId, deviceName);
            this.highlightSelectedDevice(deviceId);
        });

        return card;
    }

    // ОБНОВЛЕННЫЙ МЕТОД: Подсветка выбранного прибора
    highlightSelectedDevice(deviceId) {
        // Убираем выделение со всех карточек
        document.querySelectorAll('.device-card-compact').forEach(card => {
            card.classList.remove('selected');
        });

        // Добавляем выделение выбранной карточке
        const selectedCard = document.querySelector(`.device-card-compact[data-device-id="${deviceId}"]`);
        if (selectedCard) {
            selectedCard.classList.add('selected');
        }

        // Убираем подсветку со всех маркеров
        this.mapMarkers.forEach((marker, id) => {
            if (id !== deviceId) {
                this.resetMarkerStyle(id);
            }
        });

        // Подсвечиваем маркер выбранного прибора
        this.highlightMarker(deviceId);

        // УДАЛЕНО: Центрирование карты и открытие popup
    }

    // НОВЫЙ МЕТОД: Подсветка маркера
    highlightMarker(deviceId) {
        const marker = this.mapMarkers.get(deviceId);
        if (!marker) return;

        // Создаем подсвеченную иконку
        const highlightedIcon = L.divIcon({
            className: 'custom-marker highlighted',
            html: `
                <div style="
                    background-color: #3498db;
                    width: 16px;
                    height: 16px;
                    border-radius: 50%;
                    border: 3px solid white;
                    box-shadow: 0 0 10px rgba(52, 152, 219, 0.8);
                    position: relative;
                ">
                    <div style="
                        position: absolute;
                        top: -4px;
                        left: -4px;
                        width: 24px;
                        height: 24px;
                        border-radius: 50%;
                        border: 2px solid rgba(52, 152, 219, 0.3);
                        animation: pulse 1.5s infinite;
                    "></div>
                </div>
            `,
            iconSize: [24, 24],
            iconAnchor: [12, 12]
        });

        marker.setIcon(highlightedIcon);
    }

    // НОВЫЙ МЕТОД: Сброс стиля маркера
    resetMarkerStyle(deviceId) {
        const marker = this.mapMarkers.get(deviceId);
        if (!marker) return;

        const device = this.devices.get(deviceId);
        const iconColor = device?.connected ? 'green' : 'red';

        const defaultIcon = L.divIcon({
            className: 'custom-marker',
            html: `
                <div style="
                    background-color: ${iconColor};
                    width: 12px;
                    height: 12px;
                    border-radius: 50%;
                    border: 2px solid white;
                    box-shadow: 0 0 5px rgba(0,0,0,0.5);
                "></div>
            `,
            iconSize: [16, 16],
            iconAnchor: [8, 8]
        });

        marker.setIcon(defaultIcon);
    }

    // ОБНОВЛЕННЫЙ МЕТОД ОБНОВЛЕНИЯ КАРТОЧКИ ПРИБОРА
    updateDeviceCard(deviceId) {
        const device = this.devices.get(deviceId);
        if (!device) return;

        const card = document.querySelector(`.device-card-compact[data-device-id="${deviceId}"]`);
        if (card) {
            const newCard = this.createDeviceCard(deviceId, device);
            card.replaceWith(newCard);

            // Восстанавливаем выделение, если это выбранный прибор
            if (deviceId === this.selectedDevice) {
                this.highlightSelectedDevice(deviceId);
            }
        }
    }

    // МЕТОД ДЛЯ ОБНОВЛЕНИЯ СТАТИСТИКИ БЕЗ SELECT
    updateStats() {
        const total = this.devices.size;
        const connected = Array.from(this.devices.values()).filter(d => d.connected).length;

        document.getElementById('total-devices').textContent = total;
        document.getElementById('connected-devices').textContent = connected;
    }


    // ОБНОВЛЕННЫЙ МЕТОД: При выборе прибора также выделяем маркер на карте
    selectDevice(deviceId, deviceName) {
        console.log('Выбран прибор:', deviceId, 'Имя:', deviceName);

        this.selectedDevice = deviceId != null ? parseInt(deviceId) : null;
        this.selectedDeviceName = deviceName || `Прибор #${deviceId}`;

        console.log('Выбранный прибор:', this.selectedDevice, 'Имя:', this.selectedDeviceName);

        if (this.selectedDevice !== null) {
            // Обновляем заголовки графиков с именем прибора
            this.updateChartTitles(this.selectedDeviceName);

            // Очищаем графики перед загрузкой новых данных
            this.clearCharts();

            // Загружаем историю
            this.loadDeviceHistory();


        } else {
            // Очищаем заголовки графиков
            this.updateChartTitles('');
        }
    }

    // НОВЫЙ МЕТОД ДЛЯ ОБНОВЛЕНИЯ ЗАГОЛОВКОВ ГРАФИКОВ
    updateChartTitles(deviceName) {
        const tempTitle = document.getElementById('temperature-device-name');
        const pressureTitle = document.getElementById('pressure-device-name');

        if (deviceName) {
            tempTitle.textContent = ` - ${deviceName}`;
            pressureTitle.textContent = ` - ${deviceName}`;
            tempTitle.classList.add('active');
            pressureTitle.classList.add('active');
        } else {
            tempTitle.textContent = '';
            pressureTitle.textContent = '';
            tempTitle.classList.remove('active');
            pressureTitle.classList.remove('active');
        }
    }

    async loadDeviceHistory() {
        // Проверяем, что selectedDevice не равен null и не undefined, но разрешаем 0
        if (this.selectedDevice == null) {
            console.log('Прибор не выбран');
            return;
        }

        try {
            const response = await fetch(`/api/device/${this.selectedDevice}/history?limit=200`);
            const result = await response.json();

            console.log('Результат загрузки истории:', result);

            if (result.success && result.data.records && result.data.records.length > 0) {
                console.log(`Загружено ${result.data.records.length} записей`);
                this.updateChartsWithHistory(result.data.records);
            } else {
                console.log('Нет исторических данных для отображения');
                this.showToast('Нет исторических данных для выбранного прибора', 'warning');
            }
        } catch (error) {
            console.error('Ошибка загрузки истории:', error);
            this.showToast('Ошибка загрузки исторических данных', 'error');
        }
    }
    // НОВЫЙ МЕТОД: Инициализация карты
    initializeMap() {
        // Инициализируем карту, если контейнер существует
        const mapContainer = document.getElementById('map');
        if (!mapContainer) {
            console.warn('Контейнер для карты не найден');
            return;
        }

        // Устанавливаем начальный вид карты (например, центр Москвы)
        this.map = L.map('map').setView([55.751244, 37.618423], 7);

        // Добавляем слой OpenStreetMap
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        }).addTo(this.map);
    }

    updateMapMarkers() {
        if (!this.map) {
            console.log('Карта не инициализирована');
            return;
        }

        // Проверяем наличие deviceLocations
        if (!this.deviceLocations || Object.keys(this.deviceLocations).length === 0) {
            console.log('Информация о местоположениях не загружена, карта будет без маркеров');

            // Удаляем все существующие маркеры, если нет информации о местоположениях
            this.mapMarkers.forEach((marker, deviceId) => {
                this.map.removeLayer(marker);
            });
            this.mapMarkers.clear();

            return;
        }

        // Проходим по всем приборам
        this.devices.forEach((device, deviceId) => {
            const deviceIdStr = deviceId.toString();
            const location = this.deviceLocations[deviceIdStr];

            // Если для прибора нет координат, пропускаем
            if (!location || !location.lat || !location.lng) {
                // Удаляем маркер, если он существует, но координаты не найдены
                if (this.mapMarkers.has(deviceId)) {
                    const marker = this.mapMarkers.get(deviceId);
                    this.map.removeLayer(marker);
                    this.mapMarkers.delete(deviceId);
                }
                return;
            }

            // Получаем последние данные прибора
            const lastData = device.last_data;
            const temp = lastData?.temperature;
            const pressure = lastData?.pressure;
            const timestamp = lastData?.timestamp;
            const timeStr = timestamp ? new Date(timestamp).toLocaleTimeString() : 'Нет данных';

            // Текст для всплывающей подсказки (tooltip)
            const deviceName = device.name || `Прибор #${deviceId}`;
            const deviceAddress = location.address || 'Адрес не указан';

            const tooltipContent = `
                <div class="map-tooltip">
                    <strong>${deviceAddress}</strong><br/>

                    <div class="tooltip-data">
                        <span>Температура: ${temp !== undefined && temp !== null ? `${temp.toFixed(1)}°C` : '--'}</span><br/>
                        <span>Давление: ${pressure !== undefined && pressure !== null ? `${pressure.toFixed(0)} kPa` : '--'}</span><br/>

                    </div>
                </div>
            `;

            if (this.mapMarkers.has(deviceId)) {
                const marker = this.mapMarkers.get(deviceId);
                marker.setLatLng([location.lat, location.lng]);
                marker.setTooltipContent(tooltipContent);

                // Восстанавливаем стиль маркера (если не выбран)
                if (deviceId !== this.selectedDevice) {
                    this.resetMarkerStyle(deviceId);
                } else {
                    this.highlightMarker(deviceId);
                }
            } else {
                const iconColor = device.connected ? 'green' : 'red';
                const defaultIcon = L.divIcon({
                    className: 'custom-marker',
                    html: `
                        <div style="
                            background-color: ${iconColor};
                            width: 12px;
                            height: 12px;
                            border-radius: 50%;
                            border: 2px solid white;
                            box-shadow: 0 0 5px rgba(0,0,0,0.5);
                        "></div>
                    `,
                    iconSize: [16, 16],
                    iconAnchor: [8, 8]
                });

                // Создаем маркер ТОЛЬКО с tooltip (без popup)
                const marker = L.marker([location.lat, location.lng], {
                    icon: defaultIcon
                })
                .addTo(this.map)
                .bindTooltip(tooltipContent, {
                    direction: 'top',
                    offset: [0, -10],
                    className: 'custom-tooltip',
                    permanent: false, // Показывается только при наведении
                    sticky: true // Следует за курсором
                });

                // При клике на маркер выбираем прибор, но НЕ открываем popup
                marker.on('click', () => {
                    this.selectDevice(deviceId, deviceName);
                    this.highlightSelectedDevice(deviceId);
                    // УБРАНО: marker.openPopup();
                });

                this.mapMarkers.set(deviceId, marker);
            }
        });

        // Удаляем маркеры для приборов, которых больше нет
        const existingDeviceIds = new Set(this.devices.keys());
        for (const [deviceId, marker] of this.mapMarkers.entries()) {
            if (!existingDeviceIds.has(deviceId)) {
                this.map.removeLayer(marker);
                this.mapMarkers.delete(deviceId);
            }
        }
    }
    initializeCharts() {
        const tempCtx = document.getElementById('temperature-chart').getContext('2d');
        const pressureCtx = document.getElementById('pressure-chart').getContext('2d');

        // Общие настройки для обоих графиков - ОБНОВЛЕНЫ ПЛАГИНЫ
        const commonOptions = {
            responsive: true,
            maintainAspectRatio: false,
            animation: {
                duration: 500
            },
            plugins: {
                legend: {
                    display: true,
                    position: 'top',
                    labels: {
                        font: {
                            size: 12
                        }
                    }
                },
                tooltip: {
                    mode: 'index',
                    intersect: false,
                    callbacks: {
                        label: function(context) {
                            let label = context.dataset.label || '';
                            if (label) {
                                label += ': ';
                            }
                            if (context.parsed.y !== null) {
                                label += context.parsed.y.toFixed(2);
                                if (context.dataset.label === 'Температура') {
                                    label += '°C';
                                } else {
                                    label += ' kPa';
                                }
                            }
                            return label;
                        }
                    }
                }
            },
            scales: {
                x: {
                    type: 'time',
                    time: {
                        unit: 'minute',
                        displayFormats: {
                            millisecond: 'HH:mm:ss',
                            second: 'HH:mm:ss',
                            minute: 'HH:mm',
                            hour: 'HH:mm',
                            day: 'MM-dd',
                            week: 'MM-dd',
                            month: 'yyyy-MM',
                            quarter: 'yyyy-MM',
                            year: 'yyyy'
                        },
                        tooltipFormat: 'yyyy-MM-dd HH:mm:ss'
                    },
                    title: {
                        display: true,
                        text: 'Время'
                    },
                    grid: {
                        color: 'rgba(0, 0, 0, 0.1)'
                    },
                    ticks: {
                        autoSkip: true,
                        maxTicksLimit: 10,
                        font: {
                            size: 10
                        }
                    }
                },
                y: {
                    beginAtZero: false,
                    grid: {
                        color: 'rgba(0, 0, 0, 0.1)'
                    },
                    ticks: {
                        font: {
                            size: 10
                        }
                    }
                }
            },
            interaction: {
                intersect: false,
                mode: 'nearest'
            },
            elements: {
                point: {
                    radius: 3,
                    hoverRadius: 6
                },
                line: {
                    tension: 0.4
                }
            }
        };

        // График температуры
        this.temperatureChart = new Chart(tempCtx, {
            type: 'line',
            data: {
                datasets: [{
                    label: 'Температура',
                    borderColor: '#FF6B6B',
                    backgroundColor: 'rgba(255, 107, 107, 0.2)',
                    borderWidth: 2,
                    pointBackgroundColor: '#FF6B6B',
                    pointBorderColor: '#FFFFFF',
                    pointBorderWidth: 1,
                    pointRadius: 3,
                    pointHoverRadius: 6,
                    fill: true,
                    tension: 0.4,
                    data: []
                }]
            },
            options: {
                ...commonOptions,
                plugins: {
                    ...commonOptions.plugins,
                    title: {
                        display: true,
                        text: 'Температура',
                        font: {
                            size: 16
                        }
                    }
                },
                scales: {
                    ...commonOptions.scales,
                    y: {
                        ...commonOptions.scales.y,
                        title: {
                            display: true,
                            text: 'Температура (°C)',
                            font: {
                                size: 12
                            }
                        }
                    }
                }
            }
        });

        // График давления
        this.pressureChart = new Chart(pressureCtx, {
            type: 'line',
            data: {
                datasets: [{
                    label: 'Давление',
                    borderColor: '#4ECDC4',
                    backgroundColor: 'rgba(78, 205, 196, 0.2)',
                    borderWidth: 2,
                    pointBackgroundColor: '#4ECDC4',
                    pointBorderColor: '#FFFFFF',
                    pointBorderWidth: 1,
                    pointRadius: 3,
                    pointHoverRadius: 6,
                    fill: true,
                    tension: 0.4,
                    data: []
                }]
            },
            options: {
                ...commonOptions,
                plugins: {
                    ...commonOptions.plugins,
                    title: {
                        display: true,
                        text: 'Давление',
                        font: {
                            size: 16
                        }
                    }
                },
                scales: {
                    ...commonOptions.scales,
                    y: {
                        ...commonOptions.scales.y,
                        title: {
                            display: true,
                            text: 'Давление (kPa)',
                            font: {
                                size: 12
                            }
                        }
                    }
                }
            }
        });
    }

    // ОБНОВЛЕН МЕТОД ДЛЯ ОЧИСТКИ ГРАФИКОВ
    clearCharts() {
        if (this.temperatureChart) {
            this.temperatureChart.data.datasets[0].data = [];
            this.temperatureChart.update('none');
        }

        if (this.pressureChart) {
            this.pressureChart.data.datasets[0].data = [];
            this.pressureChart.update('none');
        }
    }
    updateCharts(data) {
        if (!this.temperatureChart || !this.pressureChart) {
            console.log('Графики не инициализированы');
            return;
        }

        const timestamp = new Date(data.timestamp);

        // Проверяем валидность timestamp
        if (isNaN(timestamp.getTime())) {
            console.warn('Невалидная дата в реальном времени:', data.timestamp);
            return;
        }

        console.log('Обновление графиков в реальном времени:', {
            timestamp: timestamp,
            temperature: data.temperature,
            pressure: data.pressure
        });

        // Температура
        if (data.temperature !== null && data.temperature !== undefined) {
            this.temperatureChart.data.datasets[0].data.push({
                x: timestamp,
                y: data.temperature
            });

            // Ограничиваем количество точек (последние 100)
            const maxPoints = 100;
            if (this.temperatureChart.data.datasets[0].data.length > maxPoints) {
                this.temperatureChart.data.datasets[0].data.shift();
            }

            this.temperatureChart.update('none');
        }

        // Давление
        if (data.pressure !== null && data.pressure !== undefined) {
            this.pressureChart.data.datasets[0].data.push({
                x: timestamp,
                y: data.pressure
            });

            // Ограничиваем количество точек (последние 100)
            const maxPoints = 100;
            if (this.pressureChart.data.datasets[0].data.length > maxPoints) {
                this.pressureChart.data.datasets[0].data.shift();
            }

            this.pressureChart.update('none');
        }
    }

    updateChartsWithHistory(records) {
        if (!records || records.length === 0) {
            console.log('Нет записей для отображения на графике');
            return;
        }

        console.log('Обновление графиков историческими данными, записей:', records.length);

        // Сортируем по времени (от старых к новым)
        records.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

        // Подготавливаем данные
        const tempData = [];
        const pressureData = [];

        records.forEach(record => {
            const timestamp = new Date(record.timestamp);

            // Проверяем, что timestamp валиден
            if (isNaN(timestamp.getTime())) {
                console.warn('Невалидная дата:', record.timestamp);
                return;
            }

            // Температура
            if (record.temperature !== null && record.temperature !== undefined) {
                tempData.push({
                    x: timestamp,
                    y: record.temperature
                });
            }

            // Давление
            if (record.pressure !== null && record.pressure !== undefined) {
                pressureData.push({
                    x: timestamp,
                    y: record.pressure
                });
            }
        });

        console.log(`Подготовлено ${tempData.length} точек температуры и ${pressureData.length} точек давления`);

        // Обновляем график температуры
        if (tempData.length > 0) {
            this.temperatureChart.data.datasets[0].data = tempData;
            this.temperatureChart.update('none');
            console.log('График температуры обновлен');
        } else {
            console.log('Нет данных температуры для графика');
        }

        // Обновляем график давления
        if (pressureData.length > 0) {
            this.pressureChart.data.datasets[0].data = pressureData;
            this.pressureChart.update('none');
            console.log('График давления обновлен');
        } else {
            console.log('Нет данных давления для графика');
        }
    }



    async refreshDevices() {
        try {
            const response = await fetch('/api/devices');
            const result = await response.json();

            if (result.success) {
                // Обновляем список приборов
                result.data.devices.forEach(device => {
                    this.devices.set(device.client_id, device);
                });

                this.updateDevicesList();

                this.updateStats();

                this.showToast('Список приборов обновлен', 'success');
            }
        } catch (error) {
            this.showToast('Ошибка обновления приборов', 'error');
        }
    }

    async exportData() {
        if (!this.selectedDevice) {
            this.showToast('Выберите прибор для экспорта', 'warning');
            return;
        }

        try {
            // Скачиваем CSV файл
            const url = `/api/export/${this.selectedDevice}?format=csv`;
            window.open(url, '_blank');

            this.showToast('Экспорт начат', 'info');
        } catch (error) {
            this.showToast('Ошибка экспорта данных', 'error');
        }
    }

    // НОВЫЕ МЕТОДЫ ДЛЯ РАБОТЫ С МОДАЛЬНЫМ ОКНОМ:
    setupModal() {
        // Загружаем текущие настройки в форму при открытии
        this.updateConfigForm();
    }

    openSettingsModal() {
        const modal = document.getElementById('settings-modal');
        modal.classList.add('active');
        document.body.style.overflow = 'hidden'; // Блокируем скролл фона
    }

    closeSettingsModal() {
        const modal = document.getElementById('settings-modal');
        modal.classList.remove('active');
        document.body.style.overflow = 'auto'; // Разблокируем скролл
    }

        // Метод saveConfig теперь закрывает модальное окно после сохранения:
    async saveConfig() {
        const url = document.getElementById('external-url').value;
        const apiKey = document.getElementById('api-key').value;
        const sendInterval = parseInt(document.getElementById('send-interval').value) || 1;

        const config = {
            external_server: {
                url: url,
                api_key: apiKey,
                send_interval: sendInterval * 3600,  // Конвертируем в секунды
                enabled: url.length > 0
            }
        };

        try {
            const response = await fetch('/api/config/update', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(config)
            });

            const result = await response.json();
            if (result.success) {
                this.showToast('Конфигурация сохранена', 'success');
                this.closeSettingsModal(); // ЗАКРЫВАЕМ МОДАЛЬНОЕ ОКНО ПОСЛЕ СОХРАНЕНИЯ
            } else {
                this.showToast('Ошибка сохранения', 'error');
            }
        } catch (error) {
            console.error('Save config error:', error);
            this.showToast('Ошибка сохранения конфигурации', 'error');
        }
    }

    // Метод testConnection обновлен для работы с модальным окном:
    async testConnection() {
        const url = document.getElementById('external-url').value;
        if (!url) {
            this.showToast('Введите URL сервера', 'warning');
            return;
        }

        const button = document.getElementById('test-connection');
        const originalText = button.innerHTML;
        button.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Проверка...';
        button.disabled = true;

        try {
            // Простая проверка доступности сервера
            const response = await fetch(url, {
                method: 'HEAD',
                mode: 'no-cors'  // Для обхода CORS
            });

            this.showToast('Сервер доступен', 'success');
        } catch (error) {
            this.showToast('Ошибка подключения к серверу', 'error');
        } finally {
            button.innerHTML = originalText;
            button.disabled = false;
        }
    }

    showToast(message, type = 'info', duration = 3000) {
        const container = document.getElementById('toast-container');

        const toast = document.createElement('div');
        toast.className = `toast ${type}`;

        const icon = {
            'success': '✅',
            'error': '❌',
            'warning': '⚠️',
            'info': 'ℹ️'
        }[type] || 'ℹ️';

        toast.innerHTML = `
            <div class="toast-icon">${icon}</div>
            <div class="toast-message">${message}</div>
        `;

        container.appendChild(toast);

        // Автоматическое удаление
        setTimeout(() => {
            if (toast.parentNode) {
                toast.style.opacity = '0';
                toast.style.transform = 'translateX(100%)';
                setTimeout(() => {
                    if (toast.parentNode) {
                        container.removeChild(toast);
                    }
                }, 300);
            }
        }, duration);
    }

    startClock() {
        const updateClock = () => {
            const now = new Date();
            document.getElementById('server-time').textContent = now.toLocaleTimeString();
        };

        updateClock();
        setInterval(updateClock, 1000);
    }
}

// Запуск приложения
document.addEventListener('DOMContentLoaded', () => {
    window.app = new SimpleGSMMonitor();
});