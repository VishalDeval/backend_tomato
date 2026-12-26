const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];

const VIEW_META = {
  customer: ['Customer Portal', 'Place orders, track deliveries live over SSE, and monitor ETA.'],
  restaurant: ['Restaurant Kitchen', 'Accept paid orders and mark them READY to trigger async dispatch.'],
  rider: ['Rider Console', 'Send Redis GEO pings, accept dispatch offers, and complete deliveries.'],
  admin: ['Admin Ops', 'Inspect deterministic delay reason counts across active orders.'],
  support: ['AI Support', 'Ask order questions grounded strictly in PostgreSQL tool data.'],
};

const state = {
  evaluation: false,
  token: sessionStorage.getItem('tomato_token') || '',
  user: JSON.parse(sessionStorage.getItem('tomato_user') || 'null'),
  demoActors: JSON.parse(sessionStorage.getItem('tomato_demo_actors') || 'null'),
  authMode: 'login',
  sse: null,
  map: null,
  riderMarker: null,
  restMarker: null,
  dropMarker: null,
  restDropLine: null,
  routeLine: null,
  trailLine: null,
  trailCoords: [],
  restLatLng: null,
  dropLatLng: null,
  riderLatLng: null,
  orderStatus: null,
};

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function ensureMap() {
  if (state.map || typeof L === 'undefined') return state.map;
  state.map = L.map('tracking-map', { zoomControl: true }).setView([28.985, 77.705], 13);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles &copy; Esri',
    maxZoom: 19,
  }).addTo(state.map);
  return state.map;
}

function updateRestAndDropLines() {
  const map = ensureMap();
  if (!map) return;

  if (state.restLatLng && state.dropLatLng) {
    const pts = [state.restLatLng, state.dropLatLng];
    if (!state.restDropLine) {
      state.restDropLine = L.polyline(pts, {
        color: '#f59e0b',
        weight: 2,
        dashArray: '5 5',
        opacity: 0.8,
      }).addTo(map);
    } else {
      state.restDropLine.setLatLngs(pts);
    }
    const km = haversineKm(
      state.restLatLng[0],
      state.restLatLng[1],
      state.dropLatLng[0],
      state.dropLatLng[1]
    );
    document.getElementById('hud-rest-drop').textContent = `Rest ↔ Drop: ${km.toFixed(2)} km`;
  }

  if (state.riderLatLng) {
    const isPickedUp = state.orderStatus === 'PICKED_UP' || state.orderStatus === 'DELIVERED';
    const target = isPickedUp ? state.dropLatLng : state.restLatLng || state.dropLatLng;
    const targetLabel = isPickedUp || !state.restLatLng ? 'Drop' : 'Rest';
    if (target) {
      const pts = [state.riderLatLng, target];
      if (!state.routeLine) {
        state.routeLine = L.polyline(pts, {
          color: '#ff4d4f',
          weight: 2.5,
          dashArray: '6 6',
          opacity: 0.9,
        }).addTo(map);
      } else {
        state.routeLine.setLatLngs(pts);
      }
      const km = haversineKm(state.riderLatLng[0], state.riderLatLng[1], target[0], target[1]);
      document.getElementById('hud-distance').textContent = `Rider → ${targetLabel}: ${km.toFixed(2)} km`;
    }
  }
}

function updateRestaurantPin(lat, lng) {
  const map = ensureMap();
  if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
  state.restLatLng = [lat, lng];
  const icon = L.divIcon({
    className: '',
    html: '<div class="map-pin rest">🍴</div>',
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });
  if (!state.restMarker) {
    state.restMarker = L.marker([lat, lng], { icon }).addTo(map).bindTooltip('Restaurant');
  } else {
    state.restMarker.setLatLng([lat, lng]);
  }
  updateRestAndDropLines();
  fitMapBounds();
}

function updateDropPin(lat, lng) {
  const map = ensureMap();
  if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
  state.dropLatLng = [lat, lng];
  const icon = L.divIcon({
    className: '',
    html: '<div class="map-pin drop">📍</div>',
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });
  if (!state.dropMarker) {
    state.dropMarker = L.marker([lat, lng], { icon }).addTo(map).bindTooltip('Customer Drop');
  } else {
    state.dropMarker.setLatLng([lat, lng]);
  }
  updateRestAndDropLines();
  fitMapBounds();
}

function updateRiderPin(lat, lng) {
  const map = ensureMap();
  if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
  state.riderLatLng = [lat, lng];
  const icon = L.divIcon({
    className: '',
    html: '<div class="map-pin">🛵</div>',
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });
  if (!state.riderMarker) {
    state.riderMarker = L.marker([lat, lng], { icon }).addTo(map).bindTooltip('Rider');
  } else {
    state.riderMarker.setLatLng([lat, lng]);
  }
  state.trailCoords.push([lat, lng]);
  if (!state.trailLine) {
    state.trailLine = L.polyline(state.trailCoords, {
      color: '#22c55e',
      weight: 3,
      opacity: 0.75,
    }).addTo(map);
  } else {
    state.trailLine.setLatLngs(state.trailCoords);
  }
  document.getElementById('hud-rider-coords').textContent = `Rider: ${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  updateRestAndDropLines();
  fitMapBounds();
}

function fitMapBounds() {
  if (!state.map) return;
  state.map.invalidateSize(false);
  const pts = [];
  if (state.riderMarker) pts.push(state.riderMarker.getLatLng());
  if (state.restMarker) pts.push(state.restMarker.getLatLng());
  if (state.dropMarker) pts.push(state.dropMarker.getLatLng());
  if (pts.length >= 2) {
    state.map.fitBounds(L.latLngBounds(pts), { padding: [55, 55], maxZoom: 14, animate: false });
  } else if (pts.length === 1) {
    state.map.setView(pts[0], 14, { animate: false });
  }
}

function resetMapTrail() {
  state.riderId = null;
  state.trailCoords = [];
  state.riderLatLng = null;
  state.restLatLng = null;
  state.dropLatLng = null;
  state.orderStatus = null;
  for (const key of ['trailLine', 'routeLine', 'restDropLine', 'riderMarker', 'restMarker', 'dropMarker']) {
    if (state[key] && state.map) {
      state.map.removeLayer(state[key]);
      state[key] = null;
    }
  }
  document.getElementById('hud-rest-drop').textContent = 'Rest ↔ Drop: —';
  document.getElementById('hud-rider-coords').textContent = 'Rider: waiting for ping…';
  document.getElementById('hud-distance').textContent = 'Rider → Target: —';
}

function toast(msg, type = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function setSession(user, token) {
  if (user.id !== state.user?.id) {
    stopPings();
    document.getElementById('btn-track-stop').click();
    document.getElementById('support-answer').textContent = '';
    document.getElementById('support-answer').classList.add('hidden');
    document.getElementById('support-order-id').value = '';
    document.getElementById('support-mode').textContent = 'Order data';
    document.getElementById('sse-log').replaceChildren();
    document.getElementById('offers-list').replaceChildren();
    deliveryList.replaceChildren();
    deliveryCount.textContent = '0';
    deliveryRequest++;
    riderLocationEdited = false;
    for (const input of riderCoords) input.value = input.defaultValue;
    closeRestaurantOptions();
    document.getElementById('rest-orders-list').replaceChildren();
    for (const id of ['track-status', 'track-payment', 'track-eta']) {
      document.getElementById(id).textContent = '—';
    }
    updatePaymentButton();
    updateStepper(null);
    resetMapTrail();
  }
  state.user = user;
  state.token = token;
  sessionStorage.setItem('tomato_user', JSON.stringify(user));
  sessionStorage.setItem('tomato_token', token);
  renderSession();
  const orderId = document.getElementById('track-order-id').value.trim();
  if (user.role === 'customer' && user.id === state.demoActors?.customers[0]?.id && orderId) connectSse(orderId);
  if (user.role === 'restaurant') refreshRestaurantOrders();
}

function renderSession() {
  const restaurant = state.user?.role === 'restaurant';
  document.getElementById('restaurant-identity').classList.toggle('hidden', !restaurant);
  document.getElementById('restaurant-uuid').textContent = restaurant ? state.user.id : '';
  const badge = document.getElementById('session-badge');
  if (state.user) {
    badge.textContent = `${state.user.role.toUpperCase()} • ${state.user.id.slice(0, 8)}`;
    badge.className = 'badge badge-active';
  } else {
    badge.textContent = 'Not signed in';
    badge.className = 'badge';
  }
  const customer = state.user?.role === 'customer';
  document.getElementById('support-form').classList.toggle('hidden', !customer);
  document.getElementById('support-login').classList.toggle('hidden', customer);
  document.getElementById('btn-pay-order').classList.toggle('hidden', !customer);
  document.getElementById('btn-cancel-order').classList.toggle('hidden', !customer);
  document.getElementById('btn-sign-out').classList.toggle('hidden', !state.user);
  const demoBar = document.getElementById('demo-actors-bar');
  demoBar.classList.toggle('hidden', !state.demoActors);
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const h = { ...headers };
  if (state.token) h.Authorization = `Bearer ${state.token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const issues = data.error?.details?.issues;
    if (path.startsWith('/api/auth/') && issues?.length) {
      throw new Error(issues.map(issue => issue.path + ': ' + issue.message).join(' · '));
    }
    if (data.error?.code === 'EMAIL_EXISTS') {
      throw new Error('This email already has an account. Log in or use a different email for a new role.');
    }
    throw new Error(data?.error?.message || `HTTP ${res.status}`);
  }
  return data;
}

async function copyId(id, label) {
  try {
    await navigator.clipboard.writeText(id);
    toast(label + ' copied');
  } catch {
    toast('Select the ' + label + ' to copy it manually.', 'err');
  }
}

document.getElementById('copy-restaurant-id').onclick = () =>
  copyId(document.getElementById('restaurant-uuid').textContent, 'Restaurant ID');

const picker = document.getElementById('restaurant-picker');
const restaurantInput = document.getElementById('order-restaurant-id');
const options = document.getElementById('restaurant-options');
let directory = null;
let directoryRequest = 0;
let searchTerm = '';

function closeRestaurantOptions() {
  directoryRequest++;
  directory = null;
  options.hidden = true;
  options.replaceChildren();
}

function filterRestaurants() {
  if (!directory) return;
  options.replaceChildren();
  for (const { id, name } of directory) {
    if (!id.includes(searchTerm) && !name.toLowerCase().includes(searchTerm)) continue;
    const button = document.createElement('button');
    button.type = 'button';
    const title = document.createElement('strong');
    title.textContent = name;
    const uuid = document.createElement('code');
    uuid.textContent = id;
    button.append(title, uuid);
    button.onclick = () => {
      restaurantInput.value = id;
      restaurantInput.focus();
      closeRestaurantOptions();
    };
    options.append(button);
  }
  if (!options.childElementCount) {
    options.textContent = directory.length ? 'No matching restaurants.' : 'No restaurants registered yet.';
  }
}

async function openRestaurantOptions() {
  if (!options.hidden) return;
  options.hidden = false;
  searchTerm = '';
  if (state.user?.role !== 'customer') {
    options.textContent = 'Sign in as a customer to see restaurants.';
    return;
  }
  const request = ++directoryRequest;
  options.textContent = 'Loading restaurants…';
  try {
    const result = await api('/api/restaurants');
    if (request !== directoryRequest) return;
    directory = result.restaurants;
    filterRestaurants();
  } catch (err) {
    if (request === directoryRequest) options.textContent = err.message;
  }
}

restaurantInput.addEventListener('focus', openRestaurantOptions);
restaurantInput.addEventListener('click', openRestaurantOptions);
restaurantInput.addEventListener('input', () => {
  openRestaurantOptions();
  searchTerm = restaurantInput.value.trim().toLowerCase();
  filterRestaurants();
});
picker.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    restaurantInput.focus();
    closeRestaurantOptions();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    openRestaurantOptions();
    const next = event.key === 'ArrowDown' ? event.target.nextElementSibling : event.target.previousElementSibling;
    (next || (event.target === restaurantInput ? options.querySelector('button') : restaurantInput))?.focus();
  } else if (event.key === 'Enter' && event.target === restaurantInput && !options.hidden) {
    event.preventDefault();
    if (options.childElementCount === 1) options.firstElementChild.click();
    else options.querySelector('button')?.focus();
  }
});
document.addEventListener('pointerdown', event => {
  if (!options.hidden && !picker.contains(event.target)) closeRestaurantOptions();
});
picker.addEventListener('focusout', event => {
  if (event.relatedTarget && !picker.contains(event.relatedTarget)) closeRestaurantOptions();
});

// Health check
async function checkHealth() {
  const pill = document.getElementById('health-pill');
  try {
    const res = await fetch('/ready', { cache: 'no-store' });
    const data = await res.json();
    if (res.ok && data.status === 'ok') {
      state.evaluation = data.evaluation;
      signupMin = data.signupPasswordMin ?? 12;
      updateSignupRule();
      document.getElementById('btn-demo-setup').classList.toggle('hidden', !data.evaluation);
      document.querySelectorAll('#auth-role option').forEach(option => {
        option.disabled = !data.staffSignup && option.value !== 'customer';
      });
      const restaurant = document.getElementById('order-restaurant-id');
      if (data.previewRestaurantId && !restaurant.value && restaurant !== document.activeElement) restaurant.value = data.previewRestaurantId;
      renderSession();
      pill.className = 'health-pill ' + (data.worker === 'ok' ? 'ok' : 'err');
      pill.textContent = data.worker === 'ok' ? 'API, database and worker online' : 'Dispatch worker offline';
    } else {
      throw new Error('degraded');
    }
  } catch {
    pill.className = 'health-pill err';
    pill.innerHTML = '<span class="pulse"></span> API Unreachable';
  }
}

// Navigation
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    const view = btn.dataset.view;
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    document.getElementById(`view-${view}`).classList.add('active');
    const [title, sub] = VIEW_META[view];
    document.getElementById('view-title').textContent = title;
    document.getElementById('view-subtitle').textContent = sub;
    if (view === 'rider') refreshDeliveries();
    if (view === 'restaurant') refreshRestaurantOrders();
    if (view === 'customer') setTimeout(() => state.map?.invalidateSize(), 60);
  });
});

// Auth Modal
document.getElementById('btn-sign-out').addEventListener('click', () => {
  state.sse?.close();
  for (const key of ['tomato_user', 'tomato_token', 'tomato_demo_actors']) {
    sessionStorage.removeItem(key);
    localStorage.removeItem(key);
  }
  window.location.reload();
});
const authModal = document.getElementById('auth-modal');
const authForm = document.getElementById('auth-form');
const authError = document.getElementById('auth-error');
const authRole = document.getElementById('auth-role');
const authPassword = document.getElementById('auth-password');
const submitAuth = document.getElementById('auth-submit-btn');
let signupMin = 12;
function updateSignupRule() {
  const rule = document.getElementById('signup-rule');
  rule.classList.toggle('hidden', state.authMode !== 'register');
  rule.textContent = 'Password must be at least ' + signupMin + ' characters and at most 72 bytes.';
}
authForm.addEventListener('input', () => { authError.textContent = ''; });
document.getElementById('btn-open-auth').addEventListener('click', () => {
  authForm.reset();
  document.querySelector('[data-auth-tab="login"]').click();
  authModal.classList.remove('hidden');
});
document.getElementById('btn-close-auth').addEventListener('click', () => authModal.classList.add('hidden'));

document.querySelectorAll('[data-auth-tab]').forEach((tab) => {
  tab.addEventListener('click', () => {
    if (submitAuth.disabled) return;
    authError.textContent = '';
    state.authMode = tab.dataset.authTab;
    updateSignupRule();
    document.querySelectorAll('[data-auth-tab]').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    const isReg = state.authMode === 'register';
    const password = document.getElementById('auth-password');
    password.autocomplete = isReg ? 'new-password' : 'current-password';
    password.placeholder = 'Password';
    authRole.disabled = !isReg;
    document.getElementById('auth-name-wrap').classList.toggle('hidden', !isReg);
    document.getElementById('auth-role-wrap').classList.toggle('hidden', !isReg);
    document.getElementById('auth-submit-btn').textContent = isReg ? 'Register' : 'Login';
  });
});

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('auth-email').value.trim();
  if (submitAuth.disabled) return;
  const password = authPassword.value;
  authError.textContent = '';
  if (state.authMode === 'register' && (password.length < signupMin || new TextEncoder().encode(password).length > 72)) {
    authError.textContent = document.getElementById('signup-rule').textContent;
    authPassword.focus();
    return;
  }
  submitAuth.disabled = true;
  document.getElementById('btn-close-auth').disabled = true;
  try {
    let data;
    if (state.authMode === 'register') {
      const name = document.getElementById('auth-name').value.trim() || 'User';
      const role = document.getElementById('auth-role').value;
      data = await api('/api/auth/register', { method: 'POST', body: { name, email, password, role } });
    } else {
      data = await api('/api/auth/login', { method: 'POST', body: { email, password } });
    }
    setSession(data.user, data.token);
    document.getElementById('auth-password').value = '';
    document.querySelector(`[data-view="${data.user.role}"]`)?.click();
    authModal.classList.add('hidden');
    toast(`Signed in as ${data.user.role}`);
  } catch (err) {
    authError.textContent = err.message;
  } finally {
    submitAuth.disabled = false;
    document.getElementById('btn-close-auth').disabled = false;
  }
});

// Quick Demo Setup
document.getElementById('btn-demo-setup').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/eval/actors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.98, lng: 77.70 },
        rider_capacity: 2,
      }),
    });
    const actors = await res.json();
    if (!res.ok) throw new Error(actors?.error?.message || 'Failed to create demo actors');

    state.demoActors = actors;
    sessionStorage.setItem('tomato_demo_actors', JSON.stringify(actors));

    // Seed rider location immediately
    const rider = actors.riders[0];
    await fetch(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 28.98, lng: 77.70 }),
    });

    document.getElementById('order-restaurant-id').value = actors.restaurants[0].id;
    document.getElementById('rider-lat').value = '28.9800';
    document.getElementById('rider-lng').value = '77.7000';
    setSession({ id: actors.customers[0].id, role: 'customer' }, actors.customers[0].token);
    toast('Demo actors created (Customer active, Rider location seeded near 28.98, 77.70)');
  } catch (err) {
    toast(err.message, 'err');
  }
});

document.querySelectorAll('[data-demo-role]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!state.demoActors) return;
    const role = btn.dataset.demoRole;
    const actor = state.demoActors[`${role}s`]?.[0];
    if (!actor) return;
    setSession({ id: actor.id, role }, actor.token);
    document.querySelector(`[data-view="${role}"]`).click();
    authModal.classList.add('hidden');
    toast(`Switched to demo ${role}`);
  });
});

// Order total preview
function updateTotalPreview() {
  const qty = Number(document.getElementById('order-item-qty').value || 0);
  const price = Number(document.getElementById('order-item-price').value || 0);
  document.getElementById('order-total-preview').textContent = `₹${((qty * price) / 100).toFixed(2)}`;
}
document.getElementById('order-item-qty').addEventListener('input', updateTotalPreview);
document.getElementById('order-item-price').addEventListener('input', updateTotalPreview);

// Place Order
document.getElementById('order-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = e.currentTarget.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const body = {
      restaurant_id: document.getElementById('order-restaurant-id').value.trim(),
      items: [{
        name: document.getElementById('order-item-name').value.trim(),
        qty: Number(document.getElementById('order-item-qty').value),
        price: Number(document.getElementById('order-item-price').value),
      }],
      drop: {
        lat: Number(document.getElementById('order-drop-lat').value),
        lng: Number(document.getElementById('order-drop-lng').value),
      },
    };
    const fingerprint = JSON.stringify([state.user?.id, body]);
    if (state.pendingOrder?.fingerprint !== fingerprint) {
      state.pendingOrder = { fingerprint, key: crypto.randomUUID() };
    }
    const order = await api('/api/orders', {
      method: 'POST', body, headers: { 'Idempotency-Key': state.pendingOrder.key },
    });
    state.pendingOrder = null;
    document.getElementById('track-order-id').value = order.id;
    updatePaymentButton(order);
    document.getElementById('rest-order-id').value = order.id;
    document.getElementById('support-order-id').value = order.id;
    toast(`Order created: ${order.id.slice(0, 8)} (${order.status})`);
    connectSse(order.id);
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    submit.disabled = false;
  }
});

// SSE Tracking
function updateStepper(status) {
  const idx = ORDER_STEPS.indexOf(status);
  document.querySelectorAll('#order-stepper .step').forEach((el) => {
    el.classList.remove('done', 'current');
    const stepIdx = ORDER_STEPS.indexOf(el.dataset.step);
    if (stepIdx >= 0 && idx >= 0) {
      if (stepIdx < idx) el.classList.add('done');
      if (stepIdx === idx) el.classList.add('current');
    }
  });
}

function appendLog(event, data) {
  const box = document.getElementById('sse-log');
  if (box.querySelector('.muted')) box.innerHTML = '';
  const line = document.createElement('div');
  line.textContent = `[${new Date().toLocaleTimeString()}] ${event}: ${JSON.stringify(data)}`;
  box.prepend(line);
}

function connectSse(orderId) {
  if (state.sse) state.sse.close();
  if (!orderId || !state.token) {
    toast('Order ID and sign-in required for SSE', 'err');
    return;
  }
  resetMapTrail();
  ensureMap();
  api(`/api/orders/${orderId}`)
    .then((order) => {
      state.orderStatus = order.status;
      if (order?.restaurant_lat != null && order?.restaurant_lng != null) {
        updateRestaurantPin(Number(order.restaurant_lat), Number(order.restaurant_lng));
      }
      if (order?.drop_lat != null && order?.drop_lng != null) {
        updateDropPin(Number(order.drop_lat), Number(order.drop_lng));
      }
    })
    .catch(() => {});

  const tag = document.getElementById('sse-status');
  const es = new EventSource(`/api/orders/${orderId}/track?token=${encodeURIComponent(state.token)}`);
  state.sse = es;

  es.onopen = () => {
    tag.textContent = 'LIVE';
    tag.className = 'tag live';
    setTimeout(() => state.map?.invalidateSize(), 100);
  };
  es.onerror = () => {
    tag.textContent = 'Error / Closed';
    tag.className = 'tag';
  };
  es.addEventListener('status', (e) => {
    const data = JSON.parse(e.data);
    state.orderStatus = data.status;
    state.riderId = data.rider_id || null;
    document.getElementById('track-status').textContent = data.status;
    if (orderId === trackingId.value.trim() && es === state.sse) {
      document.getElementById('track-payment').textContent = data.payment_status;
      updatePaymentButton(data);
    }
    if (data.restaurant_lat != null && data.restaurant_lng != null) {
      updateRestaurantPin(Number(data.restaurant_lat), Number(data.restaurant_lng));
    }
    if (data.drop_lat != null && data.drop_lng != null) {
      updateDropPin(Number(data.drop_lat), Number(data.drop_lng));
    }
    if (!state.riderId) {
      if (state.riderMarker && state.map) {
        state.map.removeLayer(state.riderMarker);
        state.riderMarker = null;
      }
      if (state.routeLine && state.map) {
        state.map.removeLayer(state.routeLine);
        state.routeLine = null;
      }
      document.getElementById('hud-rider-coords').textContent = 'Rider: waiting for rider to accept…';
      document.getElementById('hud-distance').textContent = 'Rider → Target: —';
    }
    updateRestAndDropLines();
    updateStepper(data.status);
    appendLog('status', data);
  });
  es.addEventListener('eta', (e) => {
    const data = JSON.parse(e.data);
    document.getElementById('track-eta').textContent = `${data.eta_minutes} min (${data.eta_seconds}s)`;
    appendLog('eta', data);
  });
  es.addEventListener('location', (e) => {
    const data = JSON.parse(e.data);
    if (state.riderId) {
      updateRiderPin(Number(data.lat), Number(data.lng));
    }
    appendLog('location', data);
  });
}

document.getElementById('btn-cancel-order').addEventListener('click', async () => {
  const id = document.getElementById('track-order-id').value.trim();
  if (!id) return toast('Enter an Order ID first', 'err');
  if (!window.confirm('Cancel this order?')) return;
  try {
    const order = await api(`/api/orders/${encodeURIComponent(id)}/status`, {
      method: 'POST', body: { status: 'CANCELLED' },
    });
    updatePaymentButton(order);
    toast(`Order ${order.id.slice(0, 8)} cancelled`);
    connectSse(order.id);
  } catch (err) {
    toast(err.message, 'err');
  }
});

const payButton = document.getElementById('btn-pay-order');
const trackingId = document.getElementById('track-order-id');
function updatePaymentButton(order = {}) {
  const paid = order.payment_status === 'PAID';
  payButton.disabled = paid || !trackingId.value.trim() || order.status === 'CANCELLED';
  payButton.textContent = paid ? 'Paid' : 'Pay Order (Mock)';
}
trackingId.addEventListener('input', () => {
  document.getElementById('track-payment').textContent = '—';
  updatePaymentButton();
});
updatePaymentButton();
payButton.addEventListener('click', async () => {
  const orderId = trackingId.value.trim();
  const token = state.token;
  if (!orderId || !confirm('Simulate payment for order ' + orderId + '? No money will be charged.')) return;
  payButton.disabled = true;
  payButton.textContent = 'Confirming…';
  try {
    const res = await api('/api/payments/mock', { method: 'POST', body: { order_id: orderId } });
    if (token !== state.token || orderId !== trackingId.value.trim()) return;
    document.getElementById('track-payment').textContent = res.payment_status;
    updatePaymentButton(res);
    toast('Mock payment confirmed. The restaurant can now accept your order.');
  } catch (err) {
    if (token !== state.token || orderId !== trackingId.value.trim()) return;
    updatePaymentButton();
    toast(err.message, 'err');
  }
});

document.getElementById('btn-track-start').addEventListener('click', () => {
  connectSse(document.getElementById('track-order-id').value.trim());
});
document.getElementById('btn-track-stop').addEventListener('click', () => {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
    document.getElementById('sse-status').textContent = 'Disconnected';
    document.getElementById('sse-status').className = 'tag';
  }
});

// Restaurant Queue & Controls
async function refreshRestaurantOrders() {
  const list = document.getElementById('rest-orders-list');
  const countTag = document.getElementById('rest-orders-count');
  if (!state.user || (state.user.role !== 'restaurant' && state.user.role !== 'admin')) {
    list.innerHTML = '<div class="muted">Sign in as a Restaurant (or Admin) to view incoming orders.</div>';
    countTag.textContent = '0';
    return;
  }
  try {
    const data = await api('/api/orders?limit=50');
    const orders = data.orders || [];
    countTag.textContent = String(orders.length);
    if (!orders.length) {
      list.innerHTML = '<div class="muted">No orders yet for this restaurant.</div>';
      return;
    }
    list.innerHTML = '';
    for (const o of orders) {
      const itemsText = (o.items || []).map((i) => `${i.qty}× ${i.name}`).join(', ');
      const row = document.createElement('div');
      row.className = 'order-row';
      const meta = document.createElement('div');
      meta.className = 'order-row-meta';
      const statusNote =
        o.status === 'ACCEPTED'
          ? ' (click Mark Ready to dispatch rider)'
          : o.status === 'PLACED' && o.payment_status === 'UNPAID'
          ? ' (awaiting payment)'
          : '';
      const items = document.createElement('div');
      items.className = 'order-row-items';
      items.textContent = `${itemsText || 'Order'} — ₹${(o.total / 100).toFixed(2)}`;
      const details = document.createElement('div');
      details.className = 'order-row-sub';
      details.textContent = `${o.status} • ${o.payment_status}${statusNote}`;
      const identity = document.createElement('div');
      identity.className = 'queue-order-id';
      const uuid = document.createElement('code');
      uuid.textContent = o.id;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'btn btn-ghost btn-sm';
      copy.textContent = 'Copy ID';
      copy.setAttribute('aria-label', 'Copy order ID ' + o.id);
      copy.onclick = () => copyId(o.id, 'Order ID');
      identity.append('Order ID', uuid, copy);
      meta.append(items, identity, details);

      const actions = document.createElement('div');
      actions.className = 'order-row-actions';
      const makeBtn = (label, status, cls) => {
        const b = document.createElement('button');
        b.className = `btn ${cls} btn-sm`;
        b.textContent = label;
        b.onclick = async () => {
          try {
            await api(`/api/orders/${o.id}/status`, { method: 'POST', body: { status } });
            toast(`Order ${o.id.slice(0, 8)} → ${status}`);
            refreshRestaurantOrders();
          } catch (err) {
            toast(err.message, 'err');
          }
        };
        return b;
      };
      const kitchen = state.user.role === 'restaurant';
      if (kitchen && o.status === 'PLACED' && o.payment_status === 'PAID') actions.appendChild(makeBtn('Accept', 'ACCEPTED', 'btn-primary'));
      if (kitchen && o.status === 'ACCEPTED') actions.appendChild(makeBtn('Mark Ready', 'READY', 'btn-success'));
      if (o.status === 'ACCEPTED' || o.status === (kitchen ? 'PLACED' : 'READY')) {
        actions.appendChild(makeBtn('Cancel', 'CANCELLED', 'btn-danger'));
      }
      row.append(meta, actions);
      list.appendChild(row);
    }
  } catch (err) {
    toast(err.message, 'err');
  }
}

document.getElementById('btn-refresh-rest-orders').addEventListener('click', refreshRestaurantOrders);

document.querySelectorAll('[data-rest-status]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const orderId = document.getElementById('rest-order-id').value.trim();
    try {
      const res = await api(`/api/orders/${orderId}/status`, {
        method: 'POST',
        body: { status: btn.dataset.restStatus },
      });
      document.getElementById('rest-output').textContent = JSON.stringify(res, null, 2);
      toast(`Order moved to ${res.status}`);
      refreshRestaurantOrders();
    } catch (err) {
      document.getElementById('rest-output').textContent = err.message;
      toast(err.message, 'err');
    }
  });
});

// Rider Controls
const riderCoords = ['rider-lat', 'rider-lng'].map(id => document.getElementById(id));
let riderLocationEdited = false;
for (const input of riderCoords) input.oninput = () => { riderLocationEdited = true; };

const autoPing = document.getElementById('btn-rider-auto');
let pingTimer;
function stopPings() {
  clearInterval(pingTimer);
  pingTimer = null;
  autoPing.setAttribute('aria-pressed', 'false');
  autoPing.textContent = 'Start 5s pings';
}
autoPing.onclick = () => {
  if (pingTimer) return stopPings();
  if (state.user?.role !== 'rider') return toast('Sign in as rider first', 'err');
  pingTimer = setInterval(() => pingRiderLocation(true), 5000);
  autoPing.setAttribute('aria-pressed', 'true');
  autoPing.textContent = 'Stop 5s pings';
  pingRiderLocation();
};
window.addEventListener('pagehide', stopPings);

async function pingRiderLocation(quiet = false) {
  riderLocationEdited = true;
  if (state.user?.role !== 'rider') return toast('Sign in as rider first', 'err');
  try {
    if (riderCoords.some(input => !Number.isFinite(input.valueAsNumber))) throw new Error('Enter both coordinates');
    await api(`/api/riders/${state.user.id}/location`, {
      method: 'POST',
      body: {
        lat: Number(document.getElementById('rider-lat').value),
        lng: Number(document.getElementById('rider-lng').value),
      },
    });
    if (!quiet) toast('Location updated in Redis GEO');
  } catch (err) {
    stopPings();
    toast(err.message, 'err');
  }
}

document.getElementById('btn-rider-ping').addEventListener('click', () => pingRiderLocation());

document.getElementById('btn-rider-near-rest').addEventListener('click', () => {
  document.getElementById('rider-lat').value = '28.9800';
  document.getElementById('rider-lng').value = '77.7000';
  pingRiderLocation();
});

function moveTowardDrop(order) {
  const lat = document.getElementById('rider-lat');
  const lng = document.getElementById('rider-lng');
  if (!Number.isFinite(lat.valueAsNumber) || !Number.isFinite(lng.valueAsNumber)) {
    return toast('Enter a rider location first', 'err');
  }
  lat.value = (lat.valueAsNumber + (order.drop_lat - lat.valueAsNumber) * 0.35).toFixed(4);
  lng.value = (lng.valueAsNumber + (order.drop_lng - lng.valueAsNumber) * 0.35).toFixed(4);
  return pingRiderLocation();
}

const deliveryList = document.getElementById('delivery-list');
const deliveryCount = document.getElementById('delivery-count');
let deliveryRequest = 0;

function deliveryCard(order) {
  const card = document.createElement('article');
  card.className = 'delivery-card';
  card.dataset.orderId = order.id;
  const pickedUp = order.status === 'PICKED_UP';
  const next = pickedUp ? 'DELIVERED' : 'PICKED_UP';
  card.innerHTML = `
    <div class="card-header"><strong></strong><span class="tag"></span></div>
    <div class="order-row-sub"></div>
    <div class="order-row-items"></div>
    <div class="muted"></div>
    <div class="btn-group"></div>`;
  card.querySelector('strong').textContent = 'Order ' + order.id.slice(0, 8);
  const status = card.querySelector('.tag');
  status.textContent = order.status;
  status.classList.toggle('live', pickedUp);
  card.querySelector('.order-row-sub').textContent = order.id;
  card.querySelector('.order-row-items').textContent = order.items.map(i => i.qty + '× ' + i.name).join(', ');
  card.querySelector('.muted').textContent = `Drop at ${order.drop_lat}, ${order.drop_lng}`;
  const actions = card.querySelector('.btn-group');
  if (order.route) {
    const route = document.createElement('div');
    route.className = 'tag live';
    route.textContent = `Shared route · Stop ${order.route.stop} of 2 · ${order.route.stops.map(id => id.slice(0, 8)).join(' → ')}`;
    card.insertBefore(route, actions);
  }
  const advance = document.createElement('button');
  advance.className = 'btn ' + (pickedUp ? 'btn-success' : 'btn-primary');
  advance.dataset.riderStatus = next;
  advance.textContent = 'Mark ' + next;
  advance.onclick = async () => {
    advance.disabled = true;
    const token = state.token;
    try {
      const result = await api(`/api/orders/${order.id}/status`, {
        method: 'POST', body: { status: next },
      });
      if (token === state.token) toast(`Order ${order.id.slice(0, 8)} marked ${result.status}`);
    } catch (err) {
      if (token === state.token) toast(err.message, 'err');
    } finally {
      if (token === state.token) await refreshDeliveries();
    }
  };
  if (pickedUp) {
    const move = document.createElement('button');
    move.className = 'btn btn-secondary';
    move.textContent = 'Move Closer to Drop';
    move.onclick = () => moveTowardDrop(order);
    actions.append(move);
  }
  actions.append(advance);
  return card;
}

async function refreshDeliveries() {
  const request = ++deliveryRequest;
  if (state.user?.role !== 'rider') {
    deliveryList.textContent = 'Sign in as a rider to see your deliveries.';
    deliveryCount.textContent = '0';
    return;
  }
  try {
    const { orders, location } = await api('/api/orders/active');
    if (request !== deliveryRequest) return;
    if (location && !riderLocationEdited) {
      riderCoords[0].value = location.lat.toFixed(4);
      riderCoords[1].value = location.lng.toFixed(4);
    }
    deliveryCount.textContent = orders.length;
    deliveryList.replaceChildren(...orders.map(deliveryCard));
    if (!orders.length) deliveryList.textContent = 'No active deliveries. Accept an offer to get started.';
  } catch (err) {
    if (request !== deliveryRequest) return;
    deliveryCount.textContent = '—';
    deliveryList.textContent = err.message + ' Click Refresh Deliveries to retry.';
  }
}

document.getElementById('refresh-deliveries').onclick = refreshDeliveries;

document.getElementById('btn-refresh-offers').addEventListener('click', async () => {
  if (!state.user) return toast('Sign in as rider first', 'err');
  try {
    const data = await api(`/api/riders/${state.user.id}/offers`);
    const list = document.getElementById('offers-list');
    if (!data.offers.length) {
      list.innerHTML =
        '<div class="muted">No pending offers right now. Make sure: (1) the restaurant clicked <strong>Mark Ready</strong> (not just Accept), and (2) your rider is within <strong>25 km</strong> of the restaurant (use <strong>Move Near Restaurant</strong> for demo orders near 28.98, 77.70).</div>';
      return;
    }
    list.innerHTML = '';
    for (const off of data.offers) {
      const row = document.createElement('div');
      row.className = 'offer-item';
      row.innerHTML = `<div><div><strong>Order:</strong> ${off.order_id.slice(0, 8)}</div><div class="muted">Offer: ${off.offer_id.slice(0, 8)}</div></div>`;
      const accBtn = document.createElement('button');
      accBtn.className = 'btn btn-primary btn-sm';
      accBtn.textContent = 'Accept';
      accBtn.onclick = async () => {
        accBtn.disabled = true;
        try {
          await api(`/api/riders/${state.user.id}/offers/${off.offer_id}/accept`, { method: 'POST' });
          refreshDeliveries();
          toast('Offer accepted!');
          document.getElementById('btn-refresh-offers').click();
        } catch (err) {
          toast(err.message, 'err');
          accBtn.disabled = false;
        }
      };
      row.appendChild(accBtn);
      list.appendChild(row);
    }
  } catch (err) {
    toast(err.message, 'err');
  }
});

// Admin Delays
document.getElementById('btn-refresh-delays').addEventListener('click', async () => {
  try {
    const data = await api('/api/ops/delays');
    const grid = document.getElementById('delays-grid');
    grid.innerHTML = '';
    for (const [reason, count] of Object.entries(data.counts)) {
      const card = document.createElement('div');
      card.className = 'delay-card';
      card.innerHTML = `<div class="delay-label">${reason}</div><div class="delay-count">${count}</div>`;
      grid.appendChild(card);
    }
    toast(`Loaded ${data.total_active_orders} active orders`);
  } catch (err) {
    toast(err.message, 'err');
  }
});

// AI Support
document.getElementById('support-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const orderId = document.getElementById('support-order-id').value.trim();
  const question = document.getElementById('support-question').value.trim();
  const token = state.token;
  const button = e.currentTarget.querySelector('button[type=submit]');
  const box = document.getElementById('support-answer');
  const mode = document.getElementById('support-mode');
  if (button.disabled || !question) return;
  button.disabled = true;
  box.classList.remove('hidden');
  box.textContent = 'Checking your order…';
  mode.textContent = 'Checking';
  try {
    const body = orderId ? { question, order_id: orderId } : { question };
    const data = await api('/api/support/ask', { method: 'POST', body });
    if (token !== state.token) return;
    mode.textContent = data.source === 'gemini' ? 'Gemini + order data'
      : data.source === 'fallback' ? 'Local fallback' : 'Order data';
    box.textContent = data.answer;
  } catch (err) {
    if (token !== state.token) return;
    mode.textContent = 'Request failed';
    box.textContent = orderId && err.message === 'Invalid request data'
      ? 'Enter the full order ID or leave it blank to check your latest order.' : err.message;
  } finally {
    button.disabled = false;
  }
});

renderSession();
if (state.user) document.querySelector(`.nav-item[data-view="${state.user.role}"]`)?.click();
ensureMap();
checkHealth();
setInterval(checkHealth, 15_000);
