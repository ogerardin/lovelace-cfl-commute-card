import { LitElement, html } from 'lit';
import { styles } from './styles.js';
import {
  formatTime,
  getStatusClass,
  getDisruptionReason,
  formatCallingPointsLines,
  filterOriginCallingPoint,
  filterTrains,
  sortTrains,
  shouldShowTrains,
  getTrainCategory,
  getTrainNumber,
  getReliabilityClass,
} from './utils.js';
import './editor.js';

console.info(
  '%c CFL-COMMUTE-CARD \n%c Version 2.8.2 ',
  'color: cyan; font-weight: bold; background: black',
  'color: white; font-weight: bold; background: dimgray',
);

const CALLING_POINTS_VISIBLE_LINES = 3

class Cycler {
  constructor(el, pauseMs) {
    this.el = el
    this.pauseMs = pauseMs
    this.line = 0
    this.alive = false
    this._timer = null
    this._raf = null
  }

  start() {
    this.alive = true
    this.line = 0
    const children = Array.from(this.el.children)
    this.originalCount = children.length
    if (this.originalCount <= CALLING_POINTS_VISIBLE_LINES) return

    let y = 0
    this.steps = children.map(child => {
      const pos = y
      y += child.offsetHeight
      return pos
    })
    this.steps.push(y)

    children.forEach(child => this.el.appendChild(child.cloneNode(true)))

    this._setY(0)
    this._scheduleAdvance()
  }

  _setY(y) {
    this.el.style.transform = `translateY(${y}px)`
  }

  _scheduleAdvance() {
    if (!this.alive) return
    this._timer = setTimeout(() => this._advance(), this.pauseMs)
  }

  _advance() {
    if (!this.alive) return
    this.line++

    if (this.line > this.originalCount) {
      this.line = 0
      this._setY(0)
      this._scheduleAdvance()
      return
    }

    this._animateScroll(-this.steps[this.line])
  }

  _animateScroll(targetY) {
    if (!this.alive) return
    this._stopAnimation()

    const startY = this._getCurrentY()
    const duration = 350
    const startTime = performance.now()

    const frame = (now) => {
      if (!this.alive) return
      const t = Math.min((now - startTime) / duration, 1)
      const ease = 1 - Math.pow(1 - t, 3)
      const y = startY + (targetY - startY) * ease
      this._setY(y)

      if (t < 1) {
        this._raf = requestAnimationFrame(frame)
      } else {
        this._raf = null
        this._timer = setTimeout(() => {
          if (!this.alive) return
          this._scheduleAdvance()
        }, 50)
      }
    }
    this._raf = requestAnimationFrame(frame)
  }

  _getCurrentY() {
    const m = this.el.style.transform.match(/translateY\((-?\d+(?:\.\d+)?)px\)/)
    return m ? parseFloat(m[1]) : 0
  }

  _stopAnimation() {
    if (this._raf) {
      cancelAnimationFrame(this._raf)
      this._raf = null
    }
  }

  stop() {
    this.alive = false
    this._stopAnimation()
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
    this._setY(0)
    const half = this.el.children.length / 2
    while (this.el.children.length > half) {
      this.el.removeChild(this.el.lastChild)
    }
  }
}

class CflCommuteCard extends LitElement {
  static get properties() {
    return {
      hass: { type: Object },
      config: { type: Object },
      _trains: { type: Array },
      _origin: { type: String },
      _destination: { type: String },
      _hasDisruption: { type: Boolean },
      _disruptionSeverity: { type: String },
      _disruptionMessage: { type: String },
      _resolvedStatusEntityId: { type: String },
      _loading: { type: Boolean },
      _entityNotFound: { type: Boolean },
      _returnEntityId: { type: String },
      _showReturn: { type: Boolean },
      _currentTime: { type: String },
      _historyPanelOpen: { type: Boolean },
      _histRelAttrs: { type: Object },
      _histDelAttrs: { type: Object },
    };
  }

  static get styles() {
    return styles;
  }

  constructor() {
    super();
    this._trains = [];
    this._origin = '';
    this._destination = '';
    this._hasDisruption = false;
    this._disruptionSeverity = '';
    this._disruptionMessage = '';
    this._resolvedStatusEntityId = '';
    this._loading = true;
    this._entityNotFound = false;
    this._toastTimer = null;
    this._toastElement = null;
    this._returnEntityId = null;
    this._showReturn = false;
    this._returnEntityCacheKey = null;
    this._currentTime = this._getCurrentTime();
    this._timeInterval = null;
    this._callingPointsCyclers = []
    this._historyPanelOpen = false;
    this._histRelAttrs = null;
    this._histDelAttrs = null;
  }

  _getCurrentTime() {
    return new Date().toLocaleTimeString('de-LU', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  }

  connectedCallback() {
    super.connectedCallback();
    this._timeInterval = setInterval(() => {
      this._currentTime = this._getCurrentTime();
    }, 1000);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._timeInterval) {
      clearInterval(this._timeInterval);
      this._timeInterval = null;
    }
    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }
    if (this._toastElement) {
      this._toastElement.remove();
      this._toastElement = null;
    }
    this._callingPointsCyclers.forEach(c => c.stop())
    this._callingPointsCyclers = []
  }

  updated(changedProps) {
    super.updated && super.updated(changedProps)
    if (changedProps.has('_trains') || changedProps.has('config')) {
      this._manageCallingPointCyclers()
    }
  }

  _manageCallingPointCyclers() {
    if (!this._trains || this._trains.length === 0) return

    const newHash = JSON.stringify(this._trains.map(t => t.calling_points || []))

    if (newHash === this._lastCallingPointsHash && this._callingPointsCyclers.length > 0) return
    this._lastCallingPointsHash = newHash

    this._callingPointsCyclers.forEach(c => c.stop())
    this._callingPointsCyclers = []

    const interval = this.config.calling_points_scroll_interval || 5000
    const scrolls = this.shadowRoot.querySelectorAll('.calling-points-scroll')

    scrolls.forEach(el => {
      const zone = el.parentElement
      if (!zone || el.scrollHeight <= zone.clientHeight) return

      const cycler = new Cycler(el, interval)
      cycler.start()
      this._callingPointsCyclers.push(cycler)
    })
  }

  setConfig(config) {
    if (!config) {
      throw new Error('Invalid configuration');
    }

    this.config = {
      hide_on_time_trains: false,
      only_show_disrupted: false,
      min_delay_to_show: 0,
      auto_refresh: true,
      refresh_interval: 60,
      calling_points_scroll_interval: 3000,
      show_route: true,
      ...config
    };

    if (config.colors) {
      if (config.colors.on_time) {
        this.style.setProperty('--custom-on-time-color', config.colors.on_time);
      }
      if (config.colors.minor_delay) {
        this.style.setProperty('--custom-minor-delay-color', config.colors.minor_delay);
      }
      if (config.colors.major_delay) {
        this.style.setProperty('--custom-major-delay-color', config.colors.major_delay);
      }
      if (config.colors.cancelled) {
        this.style.setProperty('--custom-cancelled-color', config.colors.cancelled);
      }
    }
  }

  set hass(hass) {
    this._hass = hass;

    if (!this.config) return;

    if (!this.config.entity) {
      this._loading = false;
      this._trains = [];
      return;
    }

    const summaryEntity = hass.states[this.config.entity];

    if (!summaryEntity) {
      console.error('Entity not found:', this.config.entity);
      this._entityNotFound = true;
      this._loading = false;
      this._trains = [];
      return;
    }
    this._entityNotFound = false;

    const outboundOrigin = summaryEntity.attributes.origin_name ||
                           summaryEntity.attributes.origin ||
                           summaryEntity.attributes.from_station || '';
    const outboundDest = summaryEntity.attributes.destination_name ||
                         summaryEntity.attributes.destination ||
                         summaryEntity.attributes.to_station || '';
    const outboundOriginId = summaryEntity.attributes.origin_id || '';
    const outboundDestId = summaryEntity.attributes.destination_id || '';

    const cacheKey = `${outboundOrigin}|${outboundDest}`;
    if (cacheKey !== this._returnEntityCacheKey) {
      this._returnEntityCacheKey = cacheKey;
      this._returnEntityId = this._findReturnEntity(hass, outboundOrigin, outboundDest);
    } else if (this._returnEntityId && !hass.states[this._returnEntityId]) {
      this._returnEntityCacheKey = null;
      this._returnEntityId = this._findReturnEntity(hass, outboundOrigin, outboundDest);
    }

    if (this._showReturn && !this._returnEntityId) {
      this._showReturn = false;
    }

    const activeEntityId = this._showReturn && this._returnEntityId
      ? this._returnEntityId
      : this.config.entity;
    const activeEntity = hass.states[activeEntityId];

    if (!activeEntity) {
      this._loading = false;
      this._trains = [];
      return;
    }

    if (activeEntity.attributes.all_trains && activeEntity.attributes.all_trains.length > 0) {
      const baseName = activeEntityId.replace('sensor.', '').replace('_summary', '').replace('_commute_summary', '');
      this._trains = activeEntity.attributes.all_trains.map((train, index) => {
        const rawNum = (/^\d+$/.test(String(train.train_number)))
          ? String(train.train_number)
          : String(index + 1);
        return {
          ...train,
          train_id: `sensor.${baseName}_train_${rawNum}`,
          platform: train.platform || ''
        };
      });
    } else {
      this._trains = this._getTrainsFromIndividualSensors(hass, activeEntityId);
    }

    this._origin = this._showReturn ? outboundDest : outboundOrigin;
    this._destination = this._showReturn ? outboundOrigin : outboundDest;
    if (this._trains && this._trains.length > 0) {
      this._trains = sortTrains(this._trains);
    }

    this._hasDisruption = false;
    this._disruptionSeverity = '';
    this._disruptionMessage = '';
    this._resolvedStatusEntityId = '';

    let statusEntityId;
    if (this._showReturn && this._returnEntityId) {
      const baseName = this._returnEntityId
        .replace('sensor.', '')
        .replace('_summary', '')
        .replace('_commute_summary', '');
      const autoId = `sensor.${baseName}_status`;
      if (hass.states[autoId]) {
        statusEntityId = autoId;
      }
    } else {
      statusEntityId = this.config.status_entity;
      if (!statusEntityId) {
        const baseName = this.config.entity
          .replace('sensor.', '')
          .replace('_summary', '')
          .replace('_commute_summary', '');
        const autoId = `sensor.${baseName}_status`;
        if (hass.states[autoId]) {
          statusEntityId = autoId;
        }
      }
    }

    if (statusEntityId) {
      this._resolvedStatusEntityId = statusEntityId;
      const statusEntity = hass.states[statusEntityId];
      if (statusEntity) {
        const state = (statusEntity.state || '').toLowerCase().trim();
        if (state !== 'normal' && state !== 'unknown' && state !== 'unavailable' && state !== '') {
          this._hasDisruption = true;
          if (state.includes('critical')) {
            this._disruptionSeverity = 'critical';
          } else if (state.includes('severe')) {
            this._disruptionSeverity = 'severe';
          } else if (state.includes('major')) {
            this._disruptionSeverity = 'major';
          } else {
            this._disruptionSeverity = 'minor';
          }
          this._disruptionMessage = statusEntity.attributes.message ||
                                    statusEntity.attributes.reason ||
                                    statusEntity.attributes.disruption_message || '';
        }
      }
    }

    if (this._trains && this._trains.length > 0) {
      this._trains = filterTrains(this._trains, this.config);
    }

    this._autoDiscoverHistory(hass, activeEntityId);

    this._loading = false;
    this.requestUpdate();
  }

  _findReturnEntity(hass, origin, destination) {
    if (!origin || !destination) return null;
    const originLower = origin.toLowerCase().trim();
    const destLower = destination.toLowerCase().trim();

    for (const [entityId, state] of Object.entries(hass.states)) {
      if (entityId === this.config.entity) continue;
      if (!state.attributes) continue;
      const attrs = state.attributes;
      if (!attrs.all_trains && !attrs.origin_name && !attrs.origin && !attrs.from_station) continue;
      const eOrigin = (attrs.origin_name || attrs.origin || attrs.from_station || '').toLowerCase().trim();
      const eDest = (attrs.destination_name || attrs.destination || attrs.to_station || '').toLowerCase().trim();
      if (!eOrigin || !eDest) continue;
      if (eOrigin === destLower && eDest === originLower) return entityId;
    }
    return null;
  }

  _toggleReturn() {
    this._showReturn = !this._showReturn;
    if (this._hass) this.hass = this._hass;
  }

  _getTrainsFromIndividualSensors(hass, entityId) {
    const sourceEntityId = entityId || this.config.entity;
    const baseName = sourceEntityId
      .replace('sensor.', '')
      .replace('_summary', '')
      .replace('_commute_summary', '');

    const patterns = [
      `sensor.${baseName}_train_`,
      `sensor.${baseName}_train`,
      `sensor.${baseName.replace(/_/g, '-')}_train_`,
      `sensor.${baseName.replace(/_/g, '')}_train_`,
    ];

    let trainSensors = [];
    for (const pattern of patterns) {
      const found = Object.keys(hass.states).filter(eid =>
        eid.startsWith(pattern)
      );
      if (found.length > 0) {
        trainSensors = found;
        break;
      }
    }

    trainSensors.sort((a, b) => {
      const numA = parseInt(a.match(/train[_-]?(\d+)$/i)?.[1] || '0', 10);
      const numB = parseInt(b.match(/train[_-]?(\d+)$/i)?.[1] || '0', 10);
      return numA - numB;
    });

    const trains = trainSensors.map(entityId => {
      const entity = hass.states[entityId];
      if (!entity) {
        console.warn(`cfl-commute-card: train sensor not found: ${entityId}`);
        return null;
      }

      let callingPoints = entity.attributes.calling_points ||
                         entity.attributes.stops ||
                         entity.attributes.calling_at ||
                         entity.attributes['Calling at'] ||
                         [];

      if (typeof callingPoints === 'string') {
        callingPoints = callingPoints.split(',').map(s => s.trim()).filter(s => s);
      }

      const scheduledDep = entity.attributes.scheduled_departure ||
                          entity.attributes.scheduled ||
                          entity.attributes.departure ||
                          entity.attributes.departure_time ||
                          entity.attributes.std ||
                          entity.attributes.aimed_departure_time ||
                          entity.attributes['Scheduled Departure'] ||
                          entity.state;

      const expectedDep = entity.attributes.expected_departure ||
                         entity.attributes.expected ||
                         entity.attributes.estimated ||
                         entity.attributes.estimated_departure ||
                         entity.attributes.etd ||
                         entity.attributes.expected_arrival ||
                         entity.attributes['Expected Departure'] ||
                         scheduledDep;

      const train = {
        train_id: entityId,
        scheduled_departure: scheduledDep,
        expected_departure: expectedDep,
        platform: entity.attributes.platform || entity.attributes.Platform || '',
        operator: entity.attributes.operator ||
                 entity.attributes.service_operator ||
                 entity.attributes.Operator || '',
        direction: entity.attributes.direction ||
                 entity.attributes.destination || '',
        is_cancelled: entity.attributes.is_cancelled ||
                     entity.attributes.cancelled ||
                     entity.state === 'Cancelled' ||
                     entity.state === 'Canceled' ||
                     false,
        is_no_service: entity.attributes.is_no_service ||
                      entity.attributes.no_service ||
                      entity.state === 'No service' ||
                      entity.state === 'No Service' ||
                      false,
        delay_minutes: parseInt(entity.attributes.delay_minutes ||
                               entity.attributes.delay ||
                               entity.attributes.minutes_late ||
                               entity.attributes['Delay minutes'] ||
                               '0', 10),
        delay_reason: entity.attributes.delay_reason ||
                     entity.attributes.reason ||
                     entity.attributes['Delay reason'] || '',
        cancel_reason: entity.attributes.cancel_reason ||
                      entity.attributes.cancellation_reason ||
                      entity.attributes['Cancel reason'] ||
                      entity.attributes['Cancellation reason'] || '',
        calling_points: callingPoints,
        journey_duration: entity.attributes.journey_duration ||
                         entity.attributes.duration || '',
        service_type: entity.attributes.service_type ||
                     entity.attributes.type || '',
        service_id: entity.attributes.service_id ||
                   entity.attributes.train_number || ''
      };

      return train;
    }).filter(train => train !== null);

    return trains;
  }

  getCardSize() {
    if (!this.config) return 3;
    return 2 + (this._trains?.length || 0);
  }

  render() {
    if (!this.config) return html``;
    if (!this.config.entity) {
      return this._renderEmpty('No entity selected', 'Please select a CFL Commute summary sensor in the card configuration');
    }

    if (this._loading) {
      return this._renderLoading();
    }

    if (!shouldShowTrains(this._hasDisruption, this.config.only_show_disrupted)) {
      return this._renderEmpty('No disruption detected', 'Trains will appear when there is disruption');
    }

    if (this._entityNotFound) {
      return this._renderEmpty('Entity not found', `Cannot find entity: ${this.config.entity}`);
    }

    if (!this._trains || this._trains.length === 0) {
      return this._renderEmpty();
    }

    return this._renderBoard();
  }

  _renderHeader() {
    const title = String(this.config.title || 'CFL Commute').replace(/<[^>]*>/g, '')
    return html`
      <div class="card-header">
        <div class="header-content">
          <ha-icon icon="mdi:train"></ha-icon>
          <span class="header-title">${title}</span>
          ${this._returnEntityId ? html`
            <button
              class="return-toggle ${this._showReturn ? 'active' : ''}"
              @click="${this._toggleReturn}"
              title="${this._showReturn ? 'Show outbound journey' : 'Show return journey'}"
            >
              <ha-icon icon="mdi:swap-horizontal"></ha-icon>
            </button>
          ` : ''}
        </div>
        ${this._origin && this._destination ? html`
          <div class="route${this._returnEntityId ? ' clickable-route' : ''}"
               @click="${this._returnEntityId ? this._toggleReturn : null}"
               role="${this._returnEntityId ? 'button' : null}"
               title="${this._returnEntityId ? (this._showReturn ? 'Show outbound journey' : 'Show return journey') : ''}">
            ${this._origin} → ${this._destination}
          </div>
        ` : ''}
      </div>
    `;
  }

  _renderDisruptionBanner() {
    if (!this._hasDisruption) return '';

    const severityLabels = {
      minor:    'Retards mineurs',
      major:    'Retards majeurs',
      severe:   'Perturbations importantes',
      critical: '*** PERTURBATIONS MAJEURES ***',
    };
    const label = severityLabels[this._disruptionSeverity] || '';

    return html`
      <div
        class="disruption-banner"
        @click="${() => this._showDisruptionMoreInfo()}"
        role="button"
      >
        <div class="disruption-content">
          ${label ? html`
            <span class="disruption-label">${label}</span>
          ` : ''}
          ${this._disruptionMessage ? html`
            <span class="disruption-message">${this._disruptionMessage}</span>
          ` : ''}
        </div>
      </div>
    `;
  }

  _showDisruptionMoreInfo() {
    if (!this._resolvedStatusEntityId) return;
    const event = new Event('hass-more-info', {
      bubbles: true,
      composed: true,
    });
    event.detail = { entityId: this._resolvedStatusEntityId };
    this.dispatchEvent(event);
  }

  _renderBoard() {
    return html`
      <ha-card class="departure-board">
        <div class="board-header-row">
          <span class="col-time">${this._currentTime}</span>
          <div class="col-title-wrapper">
            <span class="col-title">Départ/Abfahrt</span>
            ${this.config.show_route && this._origin && this._destination ? html`
              <span class="board-header-route${this._returnEntityId ? ' clickable-route' : ''}"
                    @click="${this._returnEntityId ? this._toggleReturn : null}"
                    role="${this._returnEntityId ? 'button' : null}"
                    title="${this._returnEntityId ? (this._showReturn ? 'Show outbound journey' : 'Show return journey') : ''}">
                ${this._origin} → ${this._destination}
              </span>
            ` : ''}
          </div>
          <span class="col-logo">
            <svg viewBox="0 0 800 220" xmlns="http://www.w3.org/2000/svg">
              <g transform="translate(685, 175)">
                <path fill="#ffffff" d="m -408.46071,-141.30974 h -102.15373 l -46.27892,70.658093 h 41.84846 l 32.09233,-48.666393 h 34.1583 c 16.29871,0 31.49546,-8.28704 40.33356,-21.9917"/>
                <path fill="#ffffff" d="m -387.96127,-92.643346 53.48716,-82.916484 h -41.82548 l -67.67391,104.908183 h 121.25286 c 16.29871,0 31.49546,-8.287034 40.33339,-21.991699 z m 0,0"/>
                <path fill="#ffffff" d="m -642.28911,-92.643346 39.3004,-60.924784 h 175.56628 c 16.3217,0 31.49547,-8.28703 40.35655,-21.9917 h -226.89569 c -10.39898,0 -20.08648,5.27987 -25.7335,14.02601 l -43.18013,66.985257 c -6.65718,10.307193 0.73463,23.896916 13.01601,23.896916 h 102.38311 l 14.18676,-21.991699 z m 0,0"/>
              </g>
            </svg>
          </span>
        </div>

        <div class="board-content">
          ${this._trains.map((train, index) => this._renderBoardRow(train, index))}
        </div>

        ${this._renderDisruptionBanner()}
        ${this._renderHistoryPanel()}
        ${this._renderFooter()}
      </ha-card>
    `;
  }

  _renderBoardRow(train, index) {
    const isEven = index % 2 === 0;
    const statusClass = getStatusClass(train);
    const hasDelay = train.expected_departure && train.expected_departure !== train.scheduled_departure;
    const category = getTrainCategory(train);
    const number = getTrainNumber(train);
    const callingPoints = filterOriginCallingPoint(train.calling_points, this._origin, train.direction || this._destination);

    return html`
      <div
        class="board-row ${isEven ? 'board-row-even' : 'board-row-odd'} ${statusClass}"
        @click="${() => this._handleTap(train)}"
        @touchstart="${this._handleTouchStart}"
        @touchend="${this._handleTouchEnd}"
        @touchmove="${this._handleTouchMove}"
      >
        <div class="row-time">
          ${formatTime(train.scheduled_departure)}
        </div>

        <div class="row-expected">
          ${hasDelay ? formatTime(train.expected_departure) : ''}
        </div>

        <div class="row-dest">
          <span class="destination">${train.direction || this._destination || ''}</span>
          ${train.is_cancelled ? html`
            <span class="cancelled-label">Train supprimé</span>
          ` : ''}
          ${!train.is_cancelled ? html`
            <div class="calling-points-zone">
              <div class="calling-points-scroll">
                ${callingPoints.length > 0
                  ? formatCallingPointsLines(callingPoints)
                  : html`<span style="visibility:hidden">—</span>`}
              </div>
            </div>
          ` : html`
            <div class="calling-points-zone"></div>
          `}
          ${getDisruptionReason(train) ? html`
            <span class="delay-reason">${getDisruptionReason(train)}</span>
          ` : ''}
        </div>

        <div class="row-train">
          ${category ? html`
            <span class="category">${category}</span>
          ` : ''}
          ${number ? html`
            <span class="number">${number}</span>
          ` : ''}
        </div>

        <div class="row-platform">
          ${train.platform || '—'}
        </div>
      </div>
    `;
  }

  _renderEmpty(message = 'No trains found', submessage = 'Check your time window or stations') {
    return html`
      <ha-card>
        ${this._renderHeader()}

        <div class="card-content empty">
          <ha-icon icon="mdi:train-variant" class="empty-icon"></ha-icon>
          <div class="empty-message">${message}</div>
          <div class="empty-submessage">${submessage}</div>
        </div>
      </ha-card>
    `;
  }

  _renderLoading() {
    return html`
      <ha-card>
        ${this._renderHeader()}

        <div class="card-content loading">
          <div class="loading-spinner"></div>
          <div class="loading-message">Loading train information...</div>
        </div>
      </ha-card>
    `;
  }

  _handleTap(train) {
    const action = this.config.tap_action?.action || 'more-info';

    switch (action) {
      case 'more-info':
        this._showMoreInfo(train);
        break;
      case 'url':
        this._openUrl(train);
        break;
      case 'navigate':
        this._navigate(train);
        break;
      case 'none':
      default:
        break;
    }
  }

  _showMoreInfo(train) {
    const event = new Event('hass-more-info', {
      bubbles: true,
      composed: true,
    });
    const entityId = train?.train_id || this.config.entity;
    event.detail = { entityId };
    this.dispatchEvent(event);
  }

  _openUrl(train) {
    const url = this.config.tap_action?.url_path;
    if (url) {
      window.open(url, '_blank');
    } else {
      const originName = encodeURIComponent(this._origin || '');
      const destName = encodeURIComponent(this._destination || '');
      const now = new Date();
      const date = now.toLocaleDateString('en-GB', {
        day: '2-digit', month: '2-digit', year: 'numeric'
      });
      const time = now.toLocaleTimeString('en-GB', {
        hour: '2-digit', minute: '2-digit'
      });
      const journeyUrl =
        `https://www.cfl.lu/fr-fr/search/searchresult` +
        `?SearchDeparture=${originName}` +
        `&SearchArrival=${destName}` +
        `&departureBullets=departure` +
        `&SearchDate=${encodeURIComponent(date)}` +
        `&SearchTime=${encodeURIComponent(time)}`;
      window.open(journeyUrl, '_blank');
    }
  }

  _navigate(train) {
    const path = this.config.tap_action?.navigation_path;
    if (path) {
      window.history.pushState(null, '', path);
      const event = new Event('location-changed', {
        bubbles: true,
        composed: true,
      });
      this.dispatchEvent(event);
    }
  }

  _handleTouchStart(e) {
    const el = e.currentTarget;
    el._pressTimer = setTimeout(() => {
      el._pressTimer = null;
      this._handleHold();
    }, 500);
  }

  _handleTouchEnd(e) {
    const el = e.currentTarget;
    if (el._pressTimer) {
      clearTimeout(el._pressTimer);
      el._pressTimer = null;
    }
  }

  _handleTouchMove(e) {
    const el = e.currentTarget;
    if (el._pressTimer) {
      clearTimeout(el._pressTimer);
      el._pressTimer = null;
    }
  }

  _handleHold() {
    const action = this.config.hold_action?.action || 'refresh';

    if (action === 'refresh') {
      this._refreshData();
    }
  }

  _refreshData() {
    if (this._hass) {
      this._hass.callService('homeassistant', 'update_entity', {
        entity_id: this.config.entity
      });
      this._showRefreshFeedback();
    }
  }

  _showRefreshFeedback() {
    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }
    if (this._toastElement) {
      this._toastElement.remove();
      this._toastElement = null;
    }
    const toast = document.createElement('div');
    toast.className = 'refresh-toast';
    toast.textContent = 'Refreshing...';
    this.shadowRoot.appendChild(toast);
    this._toastElement = toast;

    this._toastTimer = setTimeout(() => {
      this._toastTimer = null;
      this._toastElement = null;
      if (toast.isConnected) toast.remove();
    }, 2000);
  }

  _autoDiscoverHistory(hass, activeEntityId) {
    if (!this.config.show_history_panel) return;
    const activeBase = activeEntityId
      .replace('sensor.', '')
      .replace('_summary', '')
      .replace('_commute_summary', '');
    const relId = `sensor.${activeBase}_historical_reliability`;
    const delId = `sensor.${activeBase}_historical_delays`;
    const relEntity = hass.states[relId];
    const delEntity = hass.states[delId];
    if (!relEntity && !delEntity) {
      console.warn(
        'cfl-commute-card: show_history_panel enabled but no history sensors found.',
        `Expected: ${relId} / ${delId}`
      );
    }
    this._histRelAttrs = relEntity ? relEntity.attributes : null;
    this._histDelAttrs = delEntity ? delEntity.attributes : null;
  }

  _toggleHistoryPanel() {
    this._historyPanelOpen = !this._historyPanelOpen;
  }

  _renderFooter() {
    if (!this.config.show_history_panel) return '';
    return html`
      <div class="card-footer">
        <span></span>
        <button
          class="history-toggle ${this._historyPanelOpen ? 'active' : ''}"
          @click="${this._toggleHistoryPanel}"
          title="${this._historyPanelOpen ? 'Hide reliability history' : 'Show reliability history'}"
        >
          <ha-icon icon="mdi:chart-line"></ha-icon>
        </button>
      </div>
    `;
  }

  _renderHistoryPanel() {
    if (!this.config.show_history_panel || !this._historyPanelOpen) return '';

    const rel = this._histRelAttrs;
    const del = this._histDelAttrs;

    if (!rel && !del) {
      return html`
        <div class="history-panel">
          <div class="history-empty">No reliability data available yet — check back after a few updates.</div>
        </div>
      `;
    }

    const histDays = Math.min(this.config.history_days || 7, 30);
    const breakdown = rel?.daily_breakdown || [];
    const recentDays = breakdown.slice(-histDays);

    const todayPct = rel?.on_time_pct_today ?? null;
    const sevenDayPct = rel?.on_time_pct_7day ?? null;
    const thirtyDayPct = rel?.on_time_pct_30day ?? null;
    const avgDelay7d = del?.avg_delay_7day ?? null;
    const bestDay = del?.best_day ?? null;
    const worstDay = del?.worst_day ?? null;

    return html`
      <div class="history-panel">
        <div class="history-kpis">
          ${this._renderKpiPill('Today', todayPct, '%', false)}
          ${this._renderKpiPill('7-day', sevenDayPct, '%', false)}
          ${this._renderKpiPill('30-day', thirtyDayPct, '%', false)}
          ${this._renderKpiPill('Avg delay', avgDelay7d, ' min', true)}
        </div>

        ${recentDays.length > 0 ? html`
          <div class="history-days">
            ${recentDays.map(day => this._renderDaySquare(day))}
          </div>
        ` : ''}

        ${bestDay || worstDay ? html`
          <div class="history-bestworst">
            ${bestDay ? html`
              <span class="history-best">
                <ha-icon icon="mdi:thumb-up-outline"></ha-icon>
                Best: ${this._formatHistoryDate(bestDay.date)} (${bestDay.on_time_pct}%)
              </span>
            ` : html`<span></span>`}
            ${worstDay ? html`
              <span class="history-worst">
                <ha-icon icon="mdi:thumb-down-outline"></ha-icon>
                Worst: ${this._formatHistoryDate(worstDay.date)} (${worstDay.on_time_pct}%)
              </span>
            ` : ''}
          </div>
        ` : ''}
      </div>
    `;
  }

  _renderKpiPill(label, value, unit, isDelay) {
    const cls = isDelay ? 'kpi-neutral' : getReliabilityClass(value);
    const display = value !== null && value !== undefined ? `${value}${unit}` : '—';
    return html`
      <div class="kpi-pill ${cls}">
        <span class="kpi-value">${display}</span>
        <span class="kpi-label">${label}</span>
      </div>
    `;
  }

  _renderDaySquare(day) {
    const pct = day.on_time_pct;
    let cls = 'day-sq-nodata';
    if (pct !== null && pct !== undefined) {
      if (pct >= 90) cls = 'day-sq-good';
      else if (pct >= 70) cls = 'day-sq-moderate';
      else cls = 'day-sq-poor';
    }

    const [year, month, dayNum] = day.date.split('-').map(Number);
    const date = new Date(year, month - 1, dayNum);
    const dayName = date.toLocaleDateString('en-GB', { weekday: 'short' });
    const pctLabel = pct !== null && pct !== undefined ? `${Math.round(pct)}%` : '—';
    const tooltip = pct !== null && pct !== undefined
      ? `${dayName} ${dayNum}: ${pct}% on-time${day.avg_delay_minutes ? `, avg ${day.avg_delay_minutes} min late` : ''}`
      : `${dayName} ${dayNum}: No data`;

    return html`
      <div class="day-sq ${cls}" title="${tooltip}">
        <span class="day-sq-label">${dayName}</span>
        <span class="day-sq-pct">${pctLabel}</span>
      </div>
    `;
  }

  _formatHistoryDate(dateStr) {
    if (!dateStr) return '';
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(year, month - 1, day).toLocaleDateString('en-GB', {
      weekday: 'short', day: 'numeric', month: 'short'
    });
  }

  static getConfigElement() {
    return document.createElement('cfl-commute-card-editor');
  }

  static getStubConfig() {
    return {
      entity: ''
    };
  }
}

customElements.define('cfl-commute-card', CflCommuteCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: 'cfl-commute-card',
  name: 'CFL Commute Card',
  description: 'Display CFL train departures in a station departure board style',
  preview: true,
  documentationURL: 'https://github.com/ogerardin/lovelace-cfl-commute-card',
});

export default CflCommuteCard;