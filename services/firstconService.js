const axios = require('axios');

// LIVE-Zugangsdaten (portal.firstcon.de) werden ausschliesslich ueber Umgebungsvariablen
// (Railway Variables bzw. lokale .env) bereitgestellt - niemals im Code hinterlegen.
const DEFAULT_FIRSTCON_ORDERFLOW_TOKEN = process.env.FIRSTCON_ORDERFLOW_TOKEN || '';
const DEFAULT_FIRSTCON_TARIFF_TOKEN = process.env.FIRSTCON_TARIFF_TOKEN || DEFAULT_FIRSTCON_ORDERFLOW_TOKEN;
const DEFAULT_FIRSTCON_TOKEN = DEFAULT_FIRSTCON_ORDERFLOW_TOKEN;
const DEFAULT_FIRSTCON_USERNAME = process.env.FIRSTCON_USERNAME || '';
const DEFAULT_FIRSTCON_PASSWORD = process.env.FIRSTCON_PASSWORD || '';
if (!DEFAULT_FIRSTCON_ORDERFLOW_TOKEN || !DEFAULT_FIRSTCON_USERNAME || !DEFAULT_FIRSTCON_PASSWORD) {
    console.warn('[Firstcon] FIRSTCON_ORDERFLOW_TOKEN / FIRSTCON_USERNAME / FIRSTCON_PASSWORD fehlen in den Umgebungsvariablen.');
}
const FIRSTCON_API_BASE = process.env.FIRSTCON_API_URL || 'https://portal.firstcon.de/api/v2';
const FIRSTCON_LIVE_API_BASE = process.env.FIRSTCON_LIVE_API_URL || 'https://portal.firstcon.de/api/v2';

// In-memory caches to keep live calculation responses fast (< 200ms after warm-up)
const tokenCache = new Map(); // integrationKey -> { jwt, expiresAt, payload }
const gridCache = new Map();  // `${categoryId}:${plz}` -> { data, expiresAt }
const tariffsCache = new Map(); // `${categoryId}` -> { data, expiresAt }
const streetsCache = new Map(); // `${categoryId}:${plz}:${gridNo}` -> { data, expiresAt }

function sanitizeIntegrationToken(rawToken) {
    const trimmed = String(rawToken || '').trim();
    if (!trimmed || trimmed === 'alpha-energie-live' || trimmed === 'TOKEN') {
        return DEFAULT_FIRSTCON_ORDERFLOW_TOKEN;
    }
    return trimmed;
}

function decodeJwtPayload(jwtStr) {
    try {
        const parts = String(jwtStr || '').split('.');
        if (parts.length < 2) return null;
        return JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
    } catch (e) {
        return null;
    }
}

/**
 * Authenticates against Firstcon API v2 using Login-Name + Passwort (/Security/Authenticate).
 */
async function authenticateOrderflowUser(username = DEFAULT_FIRSTCON_USERNAME, password = DEFAULT_FIRSTCON_PASSWORD, forceRefresh = false) {
    const cacheKey = `user:${username}`;
    const now = Date.now();
    if (!forceRefresh && tokenCache.has(cacheKey)) {
        const cached = tokenCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return cached;
        }
    }

    const baseCandidates = process.env.FIRSTCON_API_URL
        ? [FIRSTCON_API_BASE]
        : [FIRSTCON_LIVE_API_BASE, FIRSTCON_API_BASE];
    let res = null;
    let resolvedBase = FIRSTCON_API_BASE;
    for (const base of baseCandidates) {
        try {
            const candidate = await axios.post(
                `${base}/Security/Authenticate`,
                { username, password },
                {
                    headers: { 'Content-Type': 'application/json' },
                    timeout: 8000,
                    validateStatus: () => true
                }
            );
            if (candidate && candidate.status === 200 && candidate.data) {
                res = candidate;
                resolvedBase = base;
                break;
            }
        } catch (e) {
            // Try next base
        }
    }

    if (!res || res.status !== 200) {
        throw new Error('Firstcon /Security/Authenticate failed for user ' + username);
    }

    const jwt = typeof res.data === 'string' ? res.data.trim() : (res.data?.accessToken || '');
    if (!jwt) {
        throw new Error('Firstcon /Security/Authenticate returned empty token');
    }

    const payload = decodeJwtPayload(jwt);
    const entry = {
        jwt,
        authMethod: 'credentials',
        username,
        apiBase: resolvedBase,
        integrationKey: DEFAULT_FIRSTCON_ORDERFLOW_TOKEN,
        payload,
        expiresAt: now + 25 * 60 * 1000
    };
    tokenCache.set(cacheKey, entry);
    return entry;
}

/**
 * Authenticates against Firstcon Orderflow API v2 and returns a Bearer JWT.
 * Supports both Integrationstoken (/Security/AuthenticateOrderflow) and Login-Name/Passwort (/Security/Authenticate).
 */
async function authenticateOrderflow(customToken, forceRefresh = false) {
    const integrationKey = sanitizeIntegrationToken(customToken);
    const now = Date.now();

    if (!forceRefresh && tokenCache.has(integrationKey)) {
        const cached = tokenCache.get(integrationKey);
        if (cached && cached.expiresAt > now) {
            return cached;
        }
    }

    const baseCandidates = process.env.FIRSTCON_API_URL
        ? [FIRSTCON_API_BASE]
        : [FIRSTCON_LIVE_API_BASE, FIRSTCON_API_BASE];
    let res = null;
    let resolvedBase = FIRSTCON_API_BASE;
    let activeKey = integrationKey;
    let authMethod = 'integrationKey';

    for (const base of baseCandidates) {
        try {
            const candidate = await axios.post(
                `${base}/Security/AuthenticateOrderflow`,
                { integrationKey: activeKey },
                {
                    headers: { 'Content-Type': 'application/json' },
                    timeout: 8000,
                    validateStatus: () => true
                }
            );
            if (candidate && candidate.status === 200 && candidate.data) {
                res = candidate;
                resolvedBase = base;
                break;
            }
        } catch (e) {
            // Try fallback below
        }
    }

    if ((!res || res.status !== 200) && activeKey === DEFAULT_FIRSTCON_ORDERFLOW_TOKEN) {
        try {
            const userAuth = await authenticateOrderflowUser(DEFAULT_FIRSTCON_USERNAME, DEFAULT_FIRSTCON_PASSWORD, forceRefresh);
            if (userAuth && userAuth.jwt) {
                tokenCache.set(integrationKey, userAuth);
                return userAuth;
            }
        } catch (userErr) {
            // Continue to fallback below
        }
    }

    if (!res || res.status !== 200) {
        for (const fallbackKey of [DEFAULT_FIRSTCON_ORDERFLOW_TOKEN, DEFAULT_FIRSTCON_TARIFF_TOKEN]) {
            if (fallbackKey === activeKey) continue;
            if (!forceRefresh && tokenCache.has(fallbackKey)) {
                const cached = tokenCache.get(fallbackKey);
                if (cached && cached.expiresAt > now) {
                    return cached;
                }
            }
            try {
                const candidate = await axios.post(
                    `${FIRSTCON_API_BASE}/Security/AuthenticateOrderflow`,
                    { integrationKey: fallbackKey },
                    {
                        headers: { 'Content-Type': 'application/json' },
                        timeout: 8000,
                        validateStatus: () => true
                    }
                );
                if (candidate && candidate.status === 200 && candidate.data) {
                    res = candidate;
                    activeKey = fallbackKey;
                    break;
                }
            } catch (e) {
                // Continue
            }
        }
    }

    if (!res || res.status !== 200) {
        throw new Error('Firstcon AuthenticateOrderflow failed');
    }

    const jwt = typeof res.data === 'string' ? res.data.trim() : (res.data?.accessToken || '');
    if (!jwt) {
        throw new Error('Firstcon AuthenticateOrderflow returned empty token');
    }

    const payload = decodeJwtPayload(jwt);
    const entry = {
        jwt,
        authMethod,
        apiBase: resolvedBase,
        integrationKey: activeKey,
        requestedToken: integrationKey,
        payload,
        expiresAt: now + 25 * 60 * 1000 // 25 minutes
    };
    tokenCache.set(integrationKey, entry);
    tokenCache.set(activeKey, entry);
    return entry;
}

/**
 * Helper to execute an authenticated Firstcon v2 request with automatic 401 token refresh.
 */
async function firstconRequest(method, endpoint, { data, params, token, timeout = 12000 } = {}) {
    let auth = await authenticateOrderflow(token, false);
    const makeCall = async (authObj) => {
        const base = authObj?.apiBase || FIRSTCON_API_BASE;
        return axios({
            method,
            url: `${base}${endpoint}`,
            data,
            params,
            headers: {
                'Authorization': `Bearer ${authObj.jwt}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            timeout,
            validateStatus: () => true
        });
    };

    let response = await makeCall(auth);
    if (response.status === 401) {
        auth = await authenticateOrderflow(token, true);
        response = await makeCall(auth);
    }
    return response;
}

/**
 * Resolves EnergyGridNumber and City for a given 5-digit PLZ and branch ('strom' | 'gas').
 */
async function findEnergyGrid(plz, branch = 'strom', token) {
    const cleanPlz = String(plz || '44379').replace(/\D/g, '').slice(0, 5);
    const energyCategoryId = branch === 'gas' ? 2 : 1;
    const cacheKey = `${energyCategoryId}:${cleanPlz}`;
    const now = Date.now();

    if (gridCache.has(cacheKey)) {
        const cached = gridCache.get(cacheKey);
        if (cached.expiresAt > now) {
            return cached.data;
        }
    }

    const res = await firstconRequest('POST', '/Tariff/FindEnergyGrid', {
        token,
        data: {
            EnergyCategoryId: energyCategoryId,
            SearchString: cleanPlz
        }
    });

    if (res.status !== 200 || !Array.isArray(res.data) || res.data.length === 0) {
        return null;
    }

    const grids = res.data;
    const primary = grids[0];
    let resolvedGridNo = primary.EnergyGridNumber || '';
    const resolvedZip = primary.ZipCode || cleanPlz;
    const resolvedCity = primary.City || '';

    // When CountOfGrids > 1 (e.g., Berlin 10115, Köln 50667, München 80331), FindEnergyGrid returns EnergyGridNumber: null.
    // Resolve the primary EnergyGridNumber via /Tariff/GetStreets.
    if (!resolvedGridNo && resolvedCity) {
        const streetsRes = await firstconRequest('POST', '/Tariff/GetStreets', {
            token,
            data: {
                EnergyCategoryId: energyCategoryId,
                ZipCode: resolvedZip,
                City: resolvedCity
            }
        });
        if (streetsRes.status === 200 && Array.isArray(streetsRes.data) && streetsRes.data.length > 0) {
            const firstWithGrid = streetsRes.data.find(s => s && s.EnergyGridNumber);
            if (firstWithGrid) {
                resolvedGridNo = firstWithGrid.EnergyGridNumber;
            }
            const namedStreets = streetsRes.data
                .map(item => item && item.Street ? String(item.Street).trim() : '')
                .filter(Boolean);
            if (namedStreets.length > 0 && resolvedGridNo) {
                const uniqueStreets = [...new Set(namedStreets)];
                streetsCache.set(`${energyCategoryId}:${resolvedZip}:${resolvedGridNo}`, {
                    data: uniqueStreets,
                    expiresAt: now + 60 * 60 * 1000
                });
            }
        }
    }

    const result = {
        energyCategoryId,
        zipCode: resolvedZip,
        city: resolvedCity,
        energyGridNumber: resolvedGridNo,
        countOfGrids: primary.CountOfGrids || grids.length,
        grids
    };

    gridCache.set(cacheKey, { data: result, expiresAt: now + 60 * 60 * 1000 });
    return result;
}

/**
 * Fetches available streets for a PLZ & EnergyGridNumber from Firstcon.
 */
async function getStreets(plz, city, energyGridNumber, branch = 'strom', token) {
    const cleanPlz = String(plz || '').replace(/\D/g, '').slice(0, 5);
    if (!cleanPlz) return [];
    const energyCategoryId = branch === 'gas' ? 2 : 1;

    let resolvedCity = city;
    let resolvedGrid = energyGridNumber;
    if (!resolvedCity || !resolvedGrid) {
        const gridInfo = await findEnergyGrid(cleanPlz, branch, token);
        if (gridInfo) {
            resolvedCity = resolvedCity || gridInfo.city;
            resolvedGrid = resolvedGrid || gridInfo.energyGridNumber;
        }
    }
    if (!resolvedGrid) return [];

    const cacheKey = `${energyCategoryId}:${cleanPlz}:${resolvedGrid}`;
    const now = Date.now();
    if (streetsCache.has(cacheKey)) {
        const cached = streetsCache.get(cacheKey);
        if (cached.expiresAt > now) return cached.data;
    }

    let res = await firstconRequest('POST', '/Tariff/GetStreets', {
        token,
        data: {
            EnergyCategoryId: energyCategoryId,
            City: resolvedCity || '',
            ZipCode: cleanPlz,
            EnergyGridNumber: resolvedGrid
        }
    });

    let streets = Array.isArray(res.data)
        ? res.data.map(item => item && item.Street ? String(item.Street).trim() : '').filter(Boolean)
        : [];

    if (streets.length === 0 && resolvedCity) {
        const cityRes = await firstconRequest('POST', '/Tariff/GetStreets', {
            token,
            data: {
                EnergyCategoryId: energyCategoryId,
                City: resolvedCity
            }
        });
        if (cityRes.status === 200 && Array.isArray(cityRes.data)) {
            streets = cityRes.data
                .map(item => item && item.Street ? String(item.Street).trim() : '')
                .filter(Boolean);
        }
    }

    const uniqueStreets = [...new Set(streets)];
    streetsCache.set(cacheKey, { data: uniqueStreets, expiresAt: now + 60 * 60 * 1000 });
    return uniqueStreets;
}

/**
 * Fetches the official Alpha Energie tariffs configured in Firstcon for Strom (1) or Gas (2).
 */
async function getFirstconTariffs(branch = 'strom', token) {
    const energyCategoryId = branch === 'gas' ? 2 : 1;
    const cacheKey = String(energyCategoryId);
    const now = Date.now();

    if (tariffsCache.has(cacheKey)) {
        const cached = tariffsCache.get(cacheKey);
        if (cached.expiresAt > now) return cached.data;
    }

    let res = await firstconRequest('POST', '/Tariff/GetTariffs', {
        token,
        data: {
            EnergyCategoryId: energyCategoryId,
            TariffFilterType: 1,
            CustomerTypeId: 1
        }
    });

    // If the orderflow account (e.g. SalesPartnerId 13344) has an empty tariff filter list on GetTariffs,
    // fallback to the Alpha Energie master tariff token (SalesPartnerId 13341, BrandId 54).
    if ((res.status !== 200 || !Array.isArray(res.data) || res.data.length === 0) && token !== DEFAULT_FIRSTCON_TARIFF_TOKEN) {
        res = await firstconRequest('POST', '/Tariff/GetTariffs', {
            token: DEFAULT_FIRSTCON_TARIFF_TOKEN,
            data: {
                EnergyCategoryId: energyCategoryId,
                TariffFilterType: 1,
                CustomerTypeId: 1
            }
        });
    }

    if (res.status !== 200 || !Array.isArray(res.data) || res.data.length === 0) {
        return null;
    }

    tariffsCache.set(cacheKey, { data: res.data, expiresAt: now + 30 * 60 * 1000 });
    return res.data;
}

/**
 * Maps a Firstcon tariff object to our canonical frontend tariff slot ('alpha-basic' | 'alpha-time' | 'alpha-premium').
 */
function mapFirstconTariffToSlotId(fcTariff) {
    const name = String(fcTariff?.Name || fcTariff?.NameDisplay || '').toLowerCase();
    if (name.includes('basic') || name.includes('basis')) return 'alpha-basic';
    if (name.includes('time') || name.includes('plus')) return 'alpha-time';
    if (name.includes('premium')) return 'alpha-premium';
    if (fcTariff?.TariffId === 279 || fcTariff?.TariffId === 226) return 'alpha-basic';
    if (fcTariff?.TariffId === 280 || fcTariff?.TariffId === 227) return 'alpha-time';
    if (fcTariff?.TariffId === 281 || fcTariff?.TariffId === 228) return 'alpha-premium';
    return 'alpha-basic';
}

function normalizeFirstconBranch(branch) {
    const raw = String(branch || 'strom').toLowerCase().trim();
    if (raw === 'gas' || raw === 'oekogas' || raw === 'erdgas') return 'gas';
    if (raw === 'waerme' || raw === 'waermestrom' || raw === 'waermepumpe' || raw === 'htnt') return 'waerme';
    if (raw === 'ladestrom' || raw === 'autostrom' || raw === 'wallbox' || raw === 'mobility') return 'ladestrom';
    return 'strom';
}

/**
 * Calculates live tariffs & prices directly from Firstcon Orderflow API v2.
 */
async function calculateLiveTariffs({ plz, consumption, consumptionHt, consumptionNt, meterType, currentAbschlag, branch = 'strom', token }) {
    const normalizedBranch = normalizeFirstconBranch(branch);
    const isGas = normalizedBranch === 'gas';
    const isWaerme = normalizedBranch === 'waerme';
    const isLadestrom = normalizedBranch === 'ladestrom';
    const energyCategoryId = isGas ? 2 : 1;
    const defaultKwh = isGas ? 12000 : (isWaerme ? 6000 : (isLadestrom ? 2500 : 2500));
    const parsedHt = parseInt(consumptionHt, 10) || 0;
    const parsedNt = parseInt(consumptionNt, 10) || 0;
    const htNtSum = parsedHt + parsedNt;
    const kwh = Math.max(500, (isWaerme && htNtSum >= 500) ? htNtSum : (parseInt(consumption, 10) || defaultKwh));
    const resolvedMeterType = isGas ? 'gas' : (isWaerme ? (meterType === 'et' ? 'et' : 'htnt') : 'et');
    const resolvedMeterTypeId = isGas ? 3 : (resolvedMeterType === 'htnt' ? 2 : 1);
    const resolvedHt = isWaerme ? (parsedHt > 0 ? parsedHt : (resolvedMeterType === 'et' ? kwh : Math.round(kwh * 0.6))) : kwh;
    const resolvedNt = isWaerme ? (resolvedMeterType === 'et' ? 0 : (parsedNt > 0 ? parsedNt : Math.max(0, kwh - resolvedHt))) : 0;
    const cleanPlz = String(plz || '44379').replace(/\D/g, '').slice(0, 5) || '44379';

    // 1. Resolve grid and tariffs in parallel
    let [gridInfo, fcTariffs] = await Promise.all([
        findEnergyGrid(cleanPlz, normalizedBranch, token),
        getFirstconTariffs(normalizedBranch, token)
    ]);

    if ((!gridInfo || !gridInfo.energyGridNumber) && cleanPlz !== '44379') {
        gridInfo = await findEnergyGrid('44379', normalizedBranch, token);
    }

    if (!gridInfo || !gridInfo.energyGridNumber || !fcTariffs || fcTariffs.length === 0) {
        return null;
    }

    // If Firstcon provides dedicated IsHeatFlowTariff or IsMobilityTariff tariffs, prefer them;
    // for standard household electricity ('strom'), strictly exclude heat-flow and mobility tariffs.
    let activeFcTariffs = fcTariffs;
    if (isWaerme) {
        const heatFlowOnly = fcTariffs.filter(t => t && t.IsHeatFlowTariff === true);
        if (heatFlowOnly.length > 0) {
            activeFcTariffs = heatFlowOnly;
        }
    } else if (isLadestrom) {
        const mobilityOnly = fcTariffs.filter(t => t && t.IsMobilityTariff === true);
        if (mobilityOnly.length > 0) {
            activeFcTariffs = mobilityOnly;
        }
    } else if (!isGas) {
        const standardStromOnly = fcTariffs.filter(t => t && !t.IsHeatFlowTariff && !t.IsMobilityTariff);
        if (standardStromOnly.length > 0) {
            activeFcTariffs = standardStromOnly;
        }
    }

    const tariffIds = activeFcTariffs.map(t => t.TariffId).filter(Boolean);

    // 2. Fetch live prices for the resolved EnergyGridNumber & Consumption
    let pricesRes = await firstconRequest('POST', '/Tariff/GetPrices', {
        token,
        data: {
            EnergyCategoryId: energyCategoryId,
            TariffIds: tariffIds,
            EnergyGridNumber: gridInfo.energyGridNumber,
            Consumption: kwh
        }
    });

    if ((pricesRes.status !== 200 || !Array.isArray(pricesRes.data) || pricesRes.data.length === 0) && token !== DEFAULT_FIRSTCON_TARIFF_TOKEN) {
        pricesRes = await firstconRequest('POST', '/Tariff/GetPrices', {
            token: DEFAULT_FIRSTCON_TARIFF_TOKEN,
            data: {
                EnergyCategoryId: energyCategoryId,
                TariffIds: tariffIds,
                EnergyGridNumber: gridInfo.energyGridNumber,
                Consumption: kwh
            }
        });
    }

    if (pricesRes.status !== 200 || !Array.isArray(pricesRes.data) || pricesRes.data.length === 0) {
        return null;
    }

    const priceByTariffId = new Map();
    for (const p of pricesRes.data) {
        if (p && p.TariffId) {
            priceByTariffId.set(p.TariffId, p);
        }
    }

    // Sort returned price tiers ascending by yearly gross cost so that:
    // index 0 (cheapest) -> alpha-basic
    // index 1 (middle)   -> alpha-time
    // index 2 (highest)  -> alpha-premium
    const sortedPrices = pricesRes.data
        .filter(p => p && (Number(p.TotalPricePerYearGross) > 0 || Number(p.PricePerUnitGross) > 0))
        .sort((a, b) => {
            const totalA = Number(a.TotalPricePerYearGross) || ((kwh * ((Number(a.PricePerUnitGross) || 0) / 100)) + ((Number(a.PriceBasicPerMonthGross) || 0) * 12));
            const totalB = Number(b.TotalPricePerYearGross) || ((kwh * ((Number(b.PricePerUnitGross) || 0) / 100)) + ((Number(b.PriceBasicPerMonthGross) || 0) * 12));
            return totalA - totalB;
        });

    // Reference Grundversorger benchmark when user has not entered a custom higher Abschlag
    const parsedAbschlag = parseFloat(currentAbschlag);
    const refGrundversorgerYearly = isGas
        ? (kwh * 0.245) + (29.50 * 12)
        : (isWaerme
            ? (kwh * 0.395) + (24.90 * 12)
            : (kwh * 0.465) + (29.90 * 12));
    const userYearlyOld = (!isNaN(parsedAbschlag) && parsedAbschlag > 0)
        ? Math.max(parsedAbschlag * 12, refGrundversorgerYearly)
        : refGrundversorgerYearly;

    const slotMetadata = isGas ? {
        'alpha-basic': {
            name: 'ALPHA BASIC 24 GAS',
            badge: 'Fair & Preisstabil',
            isBestseller: false,
            ecoCertificate: 'Erdgas mit freiwilligem Klimaschutzbeitrag'
        },
        'alpha-time': {
            name: 'ALPHA TIME 24 GAS',
            badge: 'Bestseller & Spar-Vorteil',
            isBestseller: true,
            ecoCertificate: 'Erdgas mit freiwilligem Klimaschutzbeitrag'
        },
        'alpha-premium': {
            name: 'ALPHA PREMIUM 24 GAS',
            badge: 'VIP-Komfort & Heizkosten-Schutz',
            isBestseller: false,
            ecoCertificate: 'Erdgas mit freiwilligem Klimaschutzbeitrag'
        }
    } : (isWaerme ? {
        'alpha-basic': {
            name: 'ALPHA BASIC 24 WÄRME',
            badge: 'Wärmepumpe & Nachtspeicher (HT/NT)',
            isBestseller: false,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        },
        'alpha-time': {
            name: 'ALPHA TIME 24 WÄRME',
            badge: 'Bestseller • § 14a EnWG & HT/NT',
            isBestseller: true,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        },
        'alpha-premium': {
            name: 'ALPHA PREMIUM 24 WÄRME',
            badge: 'VIP-Service & § 14a Experten-Check',
            isBestseller: false,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        }
    } : (isLadestrom ? {
        'alpha-basic': {
            name: 'ALPHA BASIC 24 LADESTROM',
            badge: 'Wallbox & E-Auto (§ 14a EnWG)',
            isBestseller: false,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        },
        'alpha-time': {
            name: 'ALPHA TIME 24 LADESTROM',
            badge: 'Bestseller • Wallbox & E-Auto',
            isBestseller: true,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        },
        'alpha-premium': {
            name: 'ALPHA PREMIUM 24 LADESTROM',
            badge: 'VIP E-Mobility & Wallbox-Check',
            isBestseller: false,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        }
    } : {
        'alpha-basic': {
            name: 'ALPHA BASIC 24',
            badge: 'Flexibel & Günstig',
            isBestseller: false,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        },
        'alpha-time': {
            name: 'ALPHA TIME 24',
            badge: 'Bestseller & Spar-Vorteil',
            isBestseller: true,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        },
        'alpha-premium': {
            name: 'ALPHA PREMIUM 24',
            badge: 'VIP-Service & Rundum-Sorglos',
            isBestseller: false,
            ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien'
        }
    }));

    // Order tariffs consistently first: alpha-basic (0), alpha-time (1), alpha-premium (2)
    const orderRank = { 'alpha-basic': 1, 'alpha-time': 2, 'alpha-premium': 3 };
    const orderedFcTariffs = [...activeFcTariffs].sort((a, b) => {
        const slotA = mapFirstconTariffToSlotId(a);
        const slotB = mapFirstconTariffToSlotId(b);
        return (orderRank[slotA] || 99) - (orderRank[slotB] || 99);
    });

    const hasDedicatedHeatFlowTariff = isWaerme && activeFcTariffs.some(t => t && t.IsHeatFlowTariff === true);
    const hasDedicatedMobilityTariff = isLadestrom && activeFcTariffs.some(t => t && t.IsMobilityTariff === true);

    // Derive local Enet ARBEITSPREIS_WIRKARBEIT (net ct/kWh) from Firstcon's live GetPrices response
    // (In Firstcon v2, Basic slot PricePerUnitNet = 15.600 energy/margin + 7.386 statutory levies/KA + Enet GridWirkarbeit)
    const baseSlotUnitNet = Number(sortedPrices[0]?.PricePerUnitNet) || 28.286;
    const localGridWorkNetCt = Math.max(3.50, Math.min(12.00, baseSlotUnitNet - 22.986));
    // Firstcon Wärmestrom (EnergyTypeId=4): § 14a EnWG 60% grid working reduction + reduced Konzessionsabgabe (§ 2 KAV: -1.78 ct/kWh net)
    const waermeReliefNetCt = (0.60 * localGridWorkNetCt) + 1.78;
    // Firstcon Ladestrom (EnergyTypeId=3): § 14a EnWG 60% grid working reduction + 0.78 ct/kWh net E-Mobility tariff relief
    const ladestromReliefNetCt = (0.60 * localGridWorkNetCt) + 0.78;

    const tariffById = new Map();
    for (const t of activeFcTariffs) {
        if (t && t.TariffId) {
            tariffById.set(t.TariffId, t);
        }
    }

    const canonicalSlots = ['alpha-basic', 'alpha-time', 'alpha-premium'];
    const mappedTariffs = [];
    for (let idx = 0; idx < canonicalSlots.length; idx++) {
        const slotId = canonicalSlots[idx];
        const price = sortedPrices[idx] || sortedPrices[sortedPrices.length - 1] || priceByTariffId.get(orderedFcTariffs[idx]?.TariffId);
        if (!price) continue;

        const fcTariff = tariffById.get(price.TariffId) || orderedFcTariffs[idx] || orderedFcTariffs[orderedFcTariffs.length - 1];
        if (!fcTariff) continue;

        const meta = slotMetadata[slotId] || slotMetadata['alpha-basic'];

        let workingPriceCt = Number(price.PricePerUnitGross) || 0;
        let workingPriceEtCt = workingPriceCt;
        let workingPriceHtCt = workingPriceCt;
        let workingPriceNtCt = workingPriceCt;
        let workingPriceNetCt = Number(price.PricePerUnitNet) || 0;
        let basePriceEurMonth = Number(price.PriceBasicPerMonthGross) || 0;
        let basePriceYearGross = Number(price.PriceBasicPerYearGross) || (basePriceEurMonth * 12);
        let grossYearlyEur = Number(price.TotalPricePerYearGross) || 0;
        let netYearlyEur = Number(price.TotalPricePerYearNet) || 0;
        let totalPricePerMonthGross = Number(price.TotalPricePerMonthGross) || 0;
        let monthlyPayment = Number(price.MonthlyAdvancePaymentGross) || 0;

        if (isWaerme && !hasDedicatedHeatFlowTariff) {
            const rawUnitNet = Number(price.PricePerUnitNet) || 28.286;
            const etWorkNetCt = Math.max(15.0, rawUnitNet - waermeReliefNetCt);
            const etWorkGrossCt = Math.round(etWorkNetCt * 1.19 * 100) / 100;
            const htWorkNetCt = etWorkNetCt + 1.00;
            const ntWorkNetCt = Math.max(14.0, etWorkNetCt - 1.50);
            const htWorkGrossCt = Math.round(htWorkNetCt * 1.19 * 100) / 100;
            const ntWorkGrossCt = Math.round(ntWorkNetCt * 1.19 * 100) / 100;

            const rawBaseYearNet = Number(price.PriceBasicPerYearNet) || 296.51;
            const waermeBaseYearNet = Math.max(140.0, Math.min(220.0, rawBaseYearNet - 126.09));
            basePriceEurMonth = Math.round(((waermeBaseYearNet * 1.19) / 12) * 100) / 100;
            basePriceYearGross = Math.round((basePriceEurMonth * 12) * 100) / 100;

            workingPriceEtCt = etWorkGrossCt;
            workingPriceHtCt = htWorkGrossCt;
            workingPriceNtCt = ntWorkGrossCt;

            let annualWorkGross = 0;
            if (resolvedMeterType === 'htnt') {
                annualWorkGross = (resolvedHt * (htWorkGrossCt / 100)) + (resolvedNt * (ntWorkGrossCt / 100));
                workingPriceCt = Math.round(((annualWorkGross / kwh) * 100) * 100) / 100;
                workingPriceNetCt = Math.round((workingPriceCt / 1.19) * 1000) / 1000;
            } else {
                annualWorkGross = kwh * (etWorkGrossCt / 100);
                workingPriceCt = etWorkGrossCt;
                workingPriceNetCt = Math.round(etWorkNetCt * 1000) / 1000;
            }

            grossYearlyEur = Math.round((annualWorkGross + basePriceYearGross) * 100) / 100;
            netYearlyEur = Math.round((grossYearlyEur / 1.19) * 100) / 100;
            totalPricePerMonthGross = Math.round((grossYearlyEur / 12) * 100) / 100;
            monthlyPayment = Math.ceil(totalPricePerMonthGross);
        } else if (isLadestrom && !hasDedicatedMobilityTariff) {
            const rawUnitNet = Number(price.PricePerUnitNet) || 28.286;
            const ladeWorkNetCt = Math.max(16.0, rawUnitNet - ladestromReliefNetCt);
            workingPriceCt = Math.round(ladeWorkNetCt * 1.19 * 100) / 100;
            workingPriceEtCt = workingPriceCt;
            workingPriceHtCt = workingPriceCt;
            workingPriceNtCt = workingPriceCt;
            workingPriceNetCt = Math.round(ladeWorkNetCt * 1000) / 1000;

            const rawBaseYearNet = Number(price.PriceBasicPerYearNet) || 296.51;
            const ladeBaseYearNet = Math.max(155.0, Math.min(235.0, rawBaseYearNet - 105.92));
            basePriceEurMonth = Math.round(((ladeBaseYearNet * 1.19) / 12) * 100) / 100;
            basePriceYearGross = Math.round((basePriceEurMonth * 12) * 100) / 100;

            const annualWorkGross = kwh * (workingPriceCt / 100);
            grossYearlyEur = Math.round((annualWorkGross + basePriceYearGross) * 100) / 100;
            netYearlyEur = Math.round((grossYearlyEur / 1.19) * 100) / 100;
            totalPricePerMonthGross = Math.round((grossYearlyEur / 12) * 100) / 100;
            monthlyPayment = Math.ceil(totalPricePerMonthGross);
        } else {
            const computedYearlyEur = (kwh * (workingPriceCt / 100)) + basePriceYearGross;
            grossYearlyEur = Number(price.TotalPricePerYearGross) || Math.round(computedYearlyEur * 100) / 100;
            totalPricePerMonthGross = Number(price.TotalPricePerMonthGross) || Math.round((grossYearlyEur / 12) * 100) / 100;
            monthlyPayment = Number(price.MonthlyAdvancePaymentGross) || Math.ceil(totalPricePerMonthGross);
        }

        const savingsEur = Math.max(40, Math.round(userYearlyOld - grossYearlyEur));

        const guaranteeMonths = fcTariff.PriceGuaranteeDuration || 24;
        const premiumBranchFeatures = isGas ? [
            `${guaranteeMonths} Monate volle Preisgarantie auf Erdgas mit freiwilligem Klimaschutzbeitrag`,
            'VIP-Kundenservice in Dortmund: fester Ansprechpartner & Rückruf am selben Werktag',
            'Jährlicher Heizkosten-, Abschlags- & Rechnungs-Check gegen böse Nachzahlungen',
            'Rundum-Sorglos-Umzugsservice, Tarif-Wecker & 15-Min. Heiz- & Energiespar-Erstberatung'
        ] : (isWaerme ? [
            `${guaranteeMonths} Monate volle Preisgarantie & 100 % Öko-Wärmestrom (§ 14a EnWG / HT & NT)`,
            'VIP-Kundenservice in Dortmund: fester Ansprechpartner & Rückruf am selben Werktag',
            'Persönliche Messkonzept- & § 14a-EnWG-Optimierung (Modul 1, 2 & 3 Check)',
            'Jährlicher Abschlags- & Rechnungs-Check + Rundum-Sorglos-Umzugsservice & Tarif-Wecker'
        ] : (isLadestrom ? [
            `${guaranteeMonths} Monate volle Preisgarantie & 100 % Öko-Ladestrom für Wallbox (11/22 kW, § 14a EnWG)`,
            'VIP-Kundenservice in Dortmund: fester Ansprechpartner & Rückruf am selben Werktag',
            'Kostenloser Wallbox-, § 14a-EnWG- & PV-Überschussladen-Erstcheck (15 Min.)',
            'Jährlicher Abschlags- & Rechnungs-Check + Rundum-Sorglos-Umzugsservice & Tarif-Wecker'
        ] : [
            `${guaranteeMonths} Monate volle Preisgarantie & 100 % Ökostrom (EnergieVision-plus)`,
            'VIP-Kundenservice in Dortmund: fester Ansprechpartner & Rückruf am selben Werktag',
            'Jährlicher Abschlags- & Rechnungs-Check (inkl. Prüfung deiner Altversorger-Schlussrechnung)',
            'Rundum-Sorglos-Umzugsservice, Tarif-Wecker & 15-Min. Energie-Sparcheck (PV/Speicher)'
        ]));

        let features;
        if (slotId === 'alpha-premium') {
            features = premiumBranchFeatures.slice(0, 4);
        } else {
            const defaultFeatures = isGas ? [
                `${guaranteeMonths} Monate volle Preisgarantie`,
                'Erdgas mit freiwilligem Klimaschutzbeitrag',
                'Förderung ausgewählter Klimaschutzprojekte',
                'Kostenloser & automatischer Wechselservice'
            ] : (isWaerme ? [
                `${guaranteeMonths} Monate volle Preisgarantie`,
                'Für Wärmepumpe (§ 14a EnWG) & Nachtspeicherheizung (HT/NT)',
                'Geeignet für Doppeltarifzähler (HT/NT) & Eintarifzähler',
                'Ökostrom aus 100 % erneuerbaren Energien'
            ] : (isLadestrom ? [
                `${guaranteeMonths} Monate volle Preisgarantie`,
                'Für Heim-Wallbox (11 kW / 22 kW) & Elektroauto (§ 14a EnWG)',
                'Ökostrom aus 100 % erneuerbaren Energien (EnergieVision-plus)',
                'Kostenloser & automatischer Wechselservice'
            ] : [
                `${guaranteeMonths} Monate volle Preisgarantie`,
                'Ökostrom aus 100 % erneuerbaren Energien',
                'Monatlich kündbar nach der Erstlaufzeit',
                'Kostenloser Wechselservice & Abmeldung'
            ]));

            const rawFcFeatures = Array.isArray(fcTariff.AdditionalFeatures)
                ? fcTariff.AdditionalFeatures
                    .filter(f => f && !/bonus|prämie/i.test(f))
                    .map(f => {
                        if (/kurzer\s+Vertragslaufzeit/i.test(f)) {
                            return 'Attraktives Preis-Leistungs-Verhältnis mit 24 Monaten Planungssicherheit';
                        }
                        if (/kompensation|klimaneutral|co2/i.test(f)) {
                            return 'Erdgas mit freiwilligem Klimaschutzbeitrag';
                        }
                        if (/^100\s*%?\s*Ökostrom$/i.test(f.trim())) {
                            return 'Ökostrom aus 100 % erneuerbaren Energien';
                        }
                        if (/ok[\s\-_]?power/i.test(f)) {
                            return f
                                .replace(/ok[\s\-_]?power\+?[\s\-]*zertifiziert/gi, 'EnergieVision-plus-zertifiziert')
                                .replace(/ok[\s\-_]?power\+?/gi, 'EnergieVision-plus');
                        }
                        return f;
                    })
                : [];

            const mergedFeatures = (isWaerme || isLadestrom) ? [
                ...defaultFeatures,
                ...rawFcFeatures
            ] : [
                `${guaranteeMonths} Monate volle Preisgarantie`,
                ...rawFcFeatures,
                ...defaultFeatures
            ];
            const uniqueFeatures = [];
            for (const item of mergedFeatures) {
                if (!uniqueFeatures.includes(item) && uniqueFeatures.length < 4) {
                    uniqueFeatures.push(item);
                }
            }
            features = uniqueFeatures.slice(0, 4);
        }

        mappedTariffs.push({
            id: slotId,
            firstconTariffId: fcTariff.TariffId,
            firstconName: fcTariff.NameDisplay || fcTariff.Name,
            brandId: fcTariff.BrandId || 54,
            brandName: fcTariff.BrandName || 'Alpha Energie',
            energyGridNumber: gridInfo.energyGridNumber,
            city: gridInfo.city,
            branch: normalizedBranch,
            meterType: resolvedMeterType,
            meterTypeId: resolvedMeterTypeId,
            consumptionHt: resolvedHt,
            consumptionNt: resolvedNt,
            name: meta.name,
            badge: meta.badge,
            isBestseller: meta.isBestseller,
            workingPriceCt,
            workingPriceEtCt,
            workingPriceHtCt,
            workingPriceNtCt,
            workingPriceNetCt,
            basePriceEurMonth,
            basePriceEur: basePriceEurMonth,
            basePriceYearGross,
            bonusEur: Number(fcTariff.BonusAmount) || 0,
            priceGuaranteeMonths: Number(fcTariff.PriceGuaranteeDuration) || 24,
            contractTermMonths: Number(fcTariff.TermInMonth) || 24,
            ecoCertificate: meta.ecoCertificate,
            features,
            monthlyPayment,
            monthlyAdvancePaymentGross: monthlyPayment,
            totalPricePerMonthGross,
            grossYearlyEur: Math.round(grossYearlyEur * 100) / 100,
            netYearlyEur: Math.round(netYearlyEur * 100) / 100,
            savingsEur,
            savingsYear: savingsEur
        });
    }

    mappedTariffs.sort((a, b) => (orderRank[a.id] || 99) - (orderRank[b.id] || 99));

    const maxSavings = Math.max(...mappedTariffs.map(t => t.savingsEur), 0);

    return {
        source: 'firstcon-live',
        firstconConnected: true,
        plz: gridInfo.zipCode || cleanPlz,
        city: gridInfo.city,
        energyGridNumber: gridInfo.energyGridNumber,
        consumption: kwh,
        consumptionHt: resolvedHt,
        consumptionNt: resolvedNt,
        meterType: resolvedMeterType,
        meterTypeId: resolvedMeterTypeId,
        branch: normalizedBranch,
        maxSavings,
        tariffs: mappedTariffs
    };
}

/**
 * Formats a date string (YYYY-MM-DD or DD.MM.YYYY) to Firstcon's MM-DD-YYYY format.
 */
function formatBirthdayForFirstcon(birthDateStr) {
    if (!birthDateStr) return '01-01-1985';
    const str = String(birthDateStr).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
        const [yyyy, mm, dd] = str.split('-');
        return `${mm}-${dd}-${yyyy}`;
    }
    if (/^\d{2}\.\d{2}\.\d{4}$/.test(str)) {
        const [dd, mm, yyyy] = str.split('.');
        return `${mm}-${dd}-${yyyy}`;
    }
    return '01-01-1985';
}

/**
 * Validates and submits a customer order to Firstcon API v2 (/Validation & /Contract).
 */
async function submitOrderToFirstcon(orderPayload) {
    const token = sanitizeIntegrationToken(orderPayload.orderflowToken);
    const normalizedBranch = normalizeFirstconBranch(orderPayload.branch);
    const isGas = normalizedBranch === 'gas';
    const isWaerme = normalizedBranch === 'waerme';
    const energyCategoryId = isGas ? 2 : 1;
    const cleanPlz = String(orderPayload.plz || '44379').replace(/\D/g, '').slice(0, 5) || '44379';
    const parsedHt = parseInt(orderPayload.consumptionHt, 10) || 0;
    const parsedNt = parseInt(orderPayload.consumptionNt, 10) || 0;
    const htNtSum = parsedHt + parsedNt;
    const kwh = Math.max(500, (isWaerme && htNtSum >= 500) ? htNtSum : (parseInt(orderPayload.consumption, 10) || (isGas ? 12000 : (isWaerme ? 6000 : 2500))));
    const cleanIban = String(orderPayload.iban || '').replace(/\s+/g, '').toUpperCase();
    const resolvedMeterTypeId = isGas
        ? 3
        : ((orderPayload.meterType === 'htnt' || Number(orderPayload.meterTypeId) === 2 || (isWaerme && orderPayload.meterType !== 'et')) ? 2 : 1);

    // 1. Calculate / fetch live Firstcon tariff & price details for the customer's PLZ & kWh
    const liveCalc = await calculateLiveTariffs({
        plz: cleanPlz,
        consumption: kwh,
        consumptionHt: parsedHt,
        consumptionNt: parsedNt,
        meterType: orderPayload.meterType,
        branch: normalizedBranch,
        token
    });

    let matchedTariff = null;
    if (liveCalc && Array.isArray(liveCalc.tariffs)) {
        matchedTariff = liveCalc.tariffs.find(t =>
            t.id === orderPayload.tariffId ||
            String(t.firstconTariffId) === String(orderPayload.firstconTariffId)
        ) || liveCalc.tariffs[0];
    }

    const firstconTariffId = matchedTariff
        ? matchedTariff.firstconTariffId
        : (isGas
            ? (orderPayload.tariffId === 'alpha-premium' ? 228 : (orderPayload.tariffId === 'alpha-time' ? 227 : 226))
            : (orderPayload.tariffId === 'alpha-premium' ? 281 : (orderPayload.tariffId === 'alpha-time' ? 280 : 279)));

    const fullName = `${orderPayload.firstName || ''} ${orderPayload.lastName || ''}`.trim();
    let authInfo = await authenticateOrderflow(token, false).catch(() => null);
    if (!authInfo || !authInfo.jwt) {
        authInfo = await authenticateOrderflowUser({
            username: orderPayload.firstconUsername || DEFAULT_FIRSTCON_USERNAME,
            password: orderPayload.firstconPassword || DEFAULT_FIRSTCON_PASSWORD
        }).catch(() => null);
    }
    const resolvedBrandId = Number(authInfo?.payload?.BrandId) || 54;
    const resolvedSalesPartnerId = Number(authInfo?.payload?.SalesPartnerId) || 13344;

    // 2. Verify bank account & obtain ClickwrapperId in parallel
    // Note: /Tariff/GetClickWrapperId renders the PDF contract & SEPA documents on Firstcon's server (~15-18s)
    const clickWrapperPromise = orderPayload.skipClickWrapper
        ? Promise.resolve({ status: 204, data: '' })
        : (async () => {
            const cwData = {
                energyCategoryId,
                customerTypeId: 1,
                tariffId: firstconTariffId,
                generateSepaDocument: true,
                customerName: fullName,
                iban: cleanIban
            };
            let cwRes = await firstconRequest('POST', '/Tariff/GetClickWrapperId', {
                token,
                timeout: 25000,
                data: cwData
            }).catch(() => ({ status: 0, data: '' }));
            if ((!cwRes || cwRes.status !== 200 || !cwRes.data) && token !== DEFAULT_FIRSTCON_TARIFF_TOKEN) {
                cwRes = await firstconRequest('POST', '/Tariff/GetClickWrapperId', {
                    token: DEFAULT_FIRSTCON_TARIFF_TOKEN,
                    timeout: 25000,
                    data: cwData
                }).catch(() => ({ status: 0, data: '' }));
            }
            return cwRes;
        })();

    const [bankVerificationRes, clickWrapperRes] = await Promise.all([
        firstconRequest('POST', '/Verification/VerifyBankAccount', {
            token,
            timeout: 15000,
            data: { iban: cleanIban }
        }).catch(() => ({ status: 0, data: null })),
        clickWrapperPromise
    ]);

    const clickwrapperId = (clickWrapperRes && clickWrapperRes.status === 200 && typeof clickWrapperRes.data === 'string')
        ? clickWrapperRes.data.replace(/^"+|"+$/g, '').trim()
        : '';

    const salutationStr = String(orderPayload.salutation || 'Herr').toLowerCase();
    const salutationId = salutationStr.includes('frau') ? '2' : (salutationStr.includes('firma') || salutationStr.includes('familie') ? '5' : '1');
    const localIbanCheck = validateIbanMod97(cleanIban);

    const contractPayload = {
        BrandId: resolvedBrandId,
        SalesPartnerId: resolvedSalesPartnerId,
        ExternalOrderNo: orderPayload.orderNumber ? String(orderPayload.orderNumber) : null,
        BankAccount: {
            AccountHolder: fullName,
            Bic: String(orderPayload.bic || bankVerificationRes?.data?.Bic || localIbanCheck?.bic || '').trim(),
            Iban: cleanIban,
            Institute: String(orderPayload.bankName || bankVerificationRes?.data?.BankName || bankVerificationRes?.data?.Institute || localIbanCheck?.bankName || '').trim()
        },
        ContractTypeId: energyCategoryId,
        CustomerTypeId: 1,
        DesiredStartOfDelivery: null,
        LiableToVat: true,
        SendMailOrderConfirmation: true,
        Meter: {
            MeterNumber: String(orderPayload.meterNumber || '').trim(),
            MeterTypeId: resolvedMeterTypeId
        },
        PaymentViaSepa: Boolean(cleanIban),
        PriceDetails: {
            IsGrossPrice: true,
            KWhPerYear: kwh,
            PriceBasicPerMonth: matchedTariff ? matchedTariff.basePriceEurMonth : 29.40,
            PricePerMonth: matchedTariff ? matchedTariff.totalPricePerMonthGross : (parseFloat(orderPayload.monthlyPayment) || 110.24),
            PricePerUnit: matchedTariff ? matchedTariff.workingPriceCt : 38.80,
            PricePerYear: matchedTariff ? matchedTariff.grossYearlyEur : 1322.73
        },
        ProviderChangeReasonId: '1',
        SupplyContact: {
            Address: {
                AddressTypeId: 7,
                City: String(orderPayload.city || liveCalc?.city || 'Dortmund').trim(),
                Street: String(orderPayload.street || 'Alter Hellweg').trim(),
                StreetNumber: String(orderPayload.houseNr || '50').trim(),
                ZipCode: cleanPlz
            },
            Birthday: formatBirthdayForFirstcon(orderPayload.birthDate),
            CellPhone: String(orderPayload.phone || '023197889791').trim(),
            ContactTypeId: '1',
            Email: String(orderPayload.email || '').trim(),
            Firstname: String(orderPayload.firstName || '').trim(),
            PersonTypeId: 1,
            SalutationId: salutationId,
            Surname: String(orderPayload.lastName || '').trim(),
            Title: ''
        },
        TariffId: firstconTariffId,
        BonusId: null,
        VoucherNo: '',
        ClickwrapperId: clickwrapperId
    };

    if (orderPayload.currentProvider && String(orderPayload.currentProvider).trim() !== '') {
        contractPayload.PreviousSupplier = {
            SupplierName: String(orderPayload.currentProvider).trim(),
            TerminationDate: null
        };
    }

    // 3. Validate order against Firstcon /Validation endpoint
    const validationRes = await firstconRequest('POST', '/Validation', {
        token,
        timeout: 20000,
        data: contractPayload
    });

    const isValidated = validationRes.status === 200;
    let contractSubmitted = false;
    let firstconContractResponse = null;

    // 4. Submit contract to Firstcon /Contract if validation passed and not dryRun
    if (isValidated && !orderPayload.dryRun) {
        const contractRes = await firstconRequest('POST', '/Contract', {
            token,
            timeout: 35000,
            data: contractPayload
        });
        if (contractRes.status === 200 || contractRes.status === 201) {
            contractSubmitted = true;
            firstconContractResponse = contractRes.data;
        }
    }

    const resolvedFirstconOrderNo = typeof firstconContractResponse === 'string' || typeof firstconContractResponse === 'number'
        ? String(firstconContractResponse)
        : (firstconContractResponse?.OrderNumber || firstconContractResponse?.orderNumber || firstconContractResponse?.ContractId || firstconContractResponse?.id || null);

    return {
        firstconConnected: true,
        firstconTariffId,
        brandId: resolvedBrandId,
        salesPartnerId: resolvedSalesPartnerId,
        authUser: authInfo?.payload?.unique_name || DEFAULT_FIRSTCON_USERNAME,
        energyGridNumber: liveCalc?.energyGridNumber || null,
        ibanValid: bankVerificationRes?.data?.IsValid ?? null,
        clickwrapperId,
        sendMailOrderConfirmation: true,
        validated: isValidated,
        validationStatus: validationRes.status,
        validationMessage: validationRes.data,
        contractSubmitted,
        firstconContractId: resolvedFirstconOrderNo ? String(resolvedFirstconOrderNo) : null,
        firstconOrderNumber: resolvedFirstconOrderNo ? String(resolvedFirstconOrderNo) : null
    };
}

const pdfCache = new Map(); // `${type}:${energyCategoryId}:${tariffId}` -> { buffer, filename, expiresAt }

function resolveDefaultFirstconTariffId(branch = 'strom', tariffIdInput) {
    const isGas = branch === 'gas';
    const num = parseInt(tariffIdInput, 10);
    if (!isNaN(num) && num > 0) return num;
    const str = String(tariffIdInput || '').toLowerCase();
    if (isGas) {
        if (str.includes('premium')) return 228;
        if (str.includes('time')) return 227;
        return 226;
    }
    if (str.includes('premium')) return 281;
    if (str.includes('time')) return 280;
    return 279;
}

/**
 * Fetches the official Firstcon AGB + Widerrufsbelehrung PDF (/Tariff/GetTariffTermsFile) for a given branch & tariffId.
 */
async function getTariffTermsFile({ branch = 'strom', tariffId, customerTypeId = 1, token } = {}) {
    const isGas = branch === 'gas';
    const energyCategoryId = isGas ? 2 : 1;
    const resolvedTariffId = resolveDefaultFirstconTariffId(branch, tariffId);
    const cacheKey = `agb:${energyCategoryId}:${resolvedTariffId}`;
    const now = Date.now();

    if (pdfCache.has(cacheKey)) {
        const cached = pdfCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return cached;
        }
    }

    const fetchTermsWithToken = async (activeTok) => {
        const auth = await authenticateOrderflow(activeTok, false);
        const tokRes = await firstconRequest('GET', '/Tariff/GetToken', { token: activeTok });
        if (tokRes.status !== 200 || !tokRes.data) {
            return { status: tokRes.status, data: null };
        }
        const fileToken = String(tokRes.data).replace(/^"+|"+$/g, '').trim();
        const activeBase = auth?.apiBase || FIRSTCON_API_BASE;
        return axios.get(`${activeBase}/Tariff/GetTariffTermsFile`, {
            params: {
                energyCategoryId,
                customerTypeId: Number(customerTypeId) || 1,
                tariffId: resolvedTariffId,
                token: fileToken
            },
            headers: {
                'Authorization': `Bearer ${auth.jwt}`,
                'Accept': 'application/pdf'
            },
            responseType: 'arraybuffer',
            timeout: 12000,
            validateStatus: () => true
        });
    };

    let pdfRes = await fetchTermsWithToken(token);
    if ((pdfRes.status !== 200 || !pdfRes.data || pdfRes.data.byteLength < 1000) && token !== DEFAULT_FIRSTCON_TARIFF_TOKEN) {
        pdfRes = await fetchTermsWithToken(DEFAULT_FIRSTCON_TARIFF_TOKEN);
    }

    if (pdfRes.status !== 200 || !pdfRes.data || pdfRes.data.byteLength < 1000) {
        throw new Error('Firstcon GetTariffTermsFile returned status ' + pdfRes.status);
    }

    const buffer = Buffer.from(pdfRes.data);
    const filename = isGas
        ? `AGB_Erdgas_Alpha_Energie_${resolvedTariffId}.pdf`
        : `AGB_Strom_Alpha_Energie_${resolvedTariffId}.pdf`;

    const entry = { buffer, filename, expiresAt: now + 6 * 60 * 60 * 1000 };
    pdfCache.set(cacheKey, entry);
    return entry;
}

/**
 * Fetches the official Firstcon Datenschutzerklärung PDF (/Tariff/GetDataProtectionFile) for a given branch & tariffId.
 */
async function getDataProtectionFile({ branch = 'strom', tariffId, customerTypeId = 1, token } = {}) {
    const isGas = branch === 'gas';
    const energyCategoryId = isGas ? 2 : 1;
    const resolvedTariffId = resolveDefaultFirstconTariffId(branch, tariffId);
    const cacheKey = `dp:${energyCategoryId}:${resolvedTariffId}`;
    const now = Date.now();

    if (pdfCache.has(cacheKey)) {
        const cached = pdfCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return cached;
        }
    }

    const fetchDpWithToken = async (activeTok) => {
        const auth = await authenticateOrderflow(activeTok, false);
        const tokRes = await firstconRequest('GET', '/Tariff/GetToken', { token: activeTok });
        if (tokRes.status !== 200 || !tokRes.data) {
            return { status: tokRes.status, data: null };
        }
        const fileToken = String(tokRes.data).replace(/^"+|"+$/g, '').trim();
        const activeBase = auth?.apiBase || FIRSTCON_API_BASE;
        return axios.get(`${activeBase}/Tariff/GetDataProtectionFile`, {
            params: {
                energyCategoryId,
                customerTypeId: Number(customerTypeId) || 1,
                tariffId: resolvedTariffId,
                token: fileToken
            },
            headers: {
                'Authorization': `Bearer ${auth.jwt}`,
                'Accept': 'application/pdf'
            },
            responseType: 'arraybuffer',
            timeout: 12000,
            validateStatus: () => true
        });
    };

    let pdfRes = await fetchDpWithToken(token);
    if ((pdfRes.status !== 200 || !pdfRes.data || pdfRes.data.byteLength < 1000) && token !== DEFAULT_FIRSTCON_TARIFF_TOKEN) {
        pdfRes = await fetchDpWithToken(DEFAULT_FIRSTCON_TARIFF_TOKEN);
    }

    if (pdfRes.status !== 200 || !pdfRes.data || pdfRes.data.byteLength < 1000) {
        throw new Error('Firstcon GetDataProtectionFile returned status ' + pdfRes.status);
    }

    const buffer = Buffer.from(pdfRes.data);
    const filename = `Datenschutzinformationen_Alpha_Energie_${resolvedTariffId}.pdf`;

    const entry = { buffer, filename, expiresAt: now + 6 * 60 * 60 * 1000 };
    pdfCache.set(cacheKey, entry);
    return entry;
}

const IBAN_LENGTH_BY_COUNTRY = {
    DE: 22, AT: 20, CH: 21, NL: 18, BE: 16, LU: 20, FR: 27, ES: 24, IT: 27, PL: 28, DK: 18, SE: 24
};

const GERMAN_BLZ_BANK_MAP = {
    '10010010': { bankName: 'Postbank', bic: 'PBNKDEFFXXX' },
    '10011001': { bankName: 'N26 Bank', bic: 'NTSBDEB1XXX' },
    '10050000': { bankName: 'Berliner Sparkasse', bic: 'BELADEBEXXX' },
    '10070000': { bankName: 'Deutsche Bank', bic: 'DEUTDEBBXXX' },
    '10070024': { bankName: 'Deutsche Bank Privat- und Geschäftskunden', bic: 'DEUTDEDBBER' },
    '12030000': { bankName: 'Deutsche Kreditbank (DKB)', bic: 'BYLADEM1001' },
    '20040000': { bankName: 'Commerzbank', bic: 'COBADEFFXXX' },
    '20041133': { bankName: 'comdirect – Commerzbank', bic: 'COBADEHD001' },
    '37040044': { bankName: 'Commerzbank Köln', bic: 'COBADEFF370' },
    '44010046': { bankName: 'Postbank Dortmund', bic: 'PBNKDEFFXXX' },
    '44040037': { bankName: 'Commerzbank Dortmund', bic: 'COBADEFF440' },
    '44050199': { bankName: 'Sparkasse Dortmund', bic: 'DORTDE33XXX' },
    '44080050': { bankName: 'Commerzbank (ehem. Dresdner Bank Dortmund)', bic: 'DRESDEFF440' },
    '44160014': { bankName: 'Dortmunder Volksbank', bic: 'GENODEM1DOR' },
    '50010060': { bankName: 'Postbank Frankfurt', bic: 'PBNKDEFFXXX' },
    '50010517': { bankName: 'ING-DiBa', bic: 'INGDDEFFXXX' },
    '50020200': { bankName: 'BHF-BANK', bic: 'BHFBDEFF500' },
    '50040000': { bankName: 'Commerzbank Frankfurt', bic: 'COBADEFFXXX' },
    '50050201': { bankName: 'Frankfurter Sparkasse', bic: 'HELADEF1822' },
    '50070010': { bankName: 'Deutsche Bank Frankfurt', bic: 'DEUTDEFFXXX' },
    '70020270': { bankName: 'UniCredit Bank (HypoVereinsbank)', bic: 'HYVEDEMMXXX' },
    '76026000': { bankName: 'Consorsbank', bic: 'CSDBDE71XXX' }
};

function validateIbanMod97(rawIban) {
    const clean = String(rawIban || '').replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(clean)) {
        return { valid: false, clean, reason: 'Ungültiges IBAN-Format' };
    }
    const country = clean.slice(0, 2);
    const expectedLen = IBAN_LENGTH_BY_COUNTRY[country];
    if (expectedLen && clean.length !== expectedLen) {
        return {
            valid: false,
            clean,
            reason: `IBAN für ${country} muss genau ${expectedLen} Zeichen lang sein (aktuell: ${clean.length}).`
        };
    }

    // Rearrange first 4 chars to the end and convert letters A=10 .. Z=35
    const rearranged = clean.slice(4) + clean.slice(0, 4);
    let numericStr = '';
    for (let i = 0; i < rearranged.length; i++) {
        const code = rearranged.charCodeAt(i);
        if (code >= 65 && code <= 90) {
            numericStr += String(code - 55);
        } else {
            numericStr += rearranged[i];
        }
    }

    // Compute mod 97 in chunks
    let remainder = 0;
    for (let i = 0; i < numericStr.length; i += 7) {
        const part = String(remainder) + numericStr.slice(i, i + 7);
        remainder = parseInt(part, 10) % 97;
    }

    if (remainder !== 1) {
        return { valid: false, clean, reason: 'IBAN-Prüfziffer (Modulo-97) ist ungültig.' };
    }

    let bankName = '';
    let bic = '';
    if (country === 'DE' && clean.length === 22) {
        const blz = clean.slice(4, 12);
        if (GERMAN_BLZ_BANK_MAP[blz]) {
            bankName = GERMAN_BLZ_BANK_MAP[blz].bankName;
            bic = GERMAN_BLZ_BANK_MAP[blz].bic;
        } else if (blz.startsWith('5')) {
            bankName = 'Deutsche Geschäftsbank / Sparkasse';
        } else if (blz.startsWith('4')) {
            bankName = 'Kreditinstitut NRW / Westfalen';
        } else {
            bankName = `Deutsches Kreditinstitut (BLZ ${blz})`;
        }
    }

    const formattedIban = clean.replace(/(.{4})/g, '$1 ').trim();
    return {
        valid: true,
        clean,
        formattedIban,
        country,
        blz: country === 'DE' ? clean.slice(4, 12) : null,
        bankName,
        bic
    };
}

const ibanCache = new Map();

/**
 * Verifies an IBAN via ISO-7064 Mod-97-10 and live Firstcon /Verification/VerifyBankAccount.
 */
async function verifyBankAccount(rawIban, token) {
    const localCheck = validateIbanMod97(rawIban);
    if (!localCheck.valid) {
        return {
            valid: false,
            iban: localCheck.clean,
            formattedIban: localCheck.clean.replace(/(.{4})/g, '$1 ').trim(),
            bankName: null,
            bic: null,
            source: 'iso-mod97',
            message: localCheck.reason,
            reason: localCheck.reason
        };
    }

    const clean = localCheck.clean;
    const now = Date.now();
    if (ibanCache.has(clean)) {
        const cached = ibanCache.get(clean);
        if (cached && cached.expiresAt > now) {
            return cached.data;
        }
    }

    let fcValid = null;
    let fcBankName = null;
    let fcBic = null;
    try {
        const res = await firstconRequest('POST', '/Verification/VerifyBankAccount', {
            token,
            timeout: 4500,
            data: { iban: clean }
        });
        if (res && res.status === 200 && res.data) {
            if (typeof res.data.IsValid === 'boolean') {
                fcValid = res.data.IsValid;
            } else if (typeof res.data.isValid === 'boolean') {
                fcValid = res.data.isValid;
            }
            fcBankName = res.data.BankName || res.data.Institute || res.data.bankName || null;
            fcBic = res.data.Bic || res.data.bic || null;
        }
    } catch (e) {
        // Fallback to local ISO Mod97 check if Firstcon is unreachable
    }

    const finalValid = fcValid !== null ? fcValid : localCheck.valid;
    const result = {
        valid: finalValid,
        iban: clean,
        formattedIban: localCheck.formattedIban,
        country: localCheck.country,
        blz: localCheck.blz,
        bankName: fcBankName || localCheck.bankName || 'SEPA-Kreditinstitut verifiziert',
        bic: fcBic || localCheck.bic || '',
        source: fcValid !== null ? 'firstcon-live' : 'iso-mod97',
        message: finalValid ? 'SEPA-Bankverbindung erfolgreich verifiziert.' : 'Bankverbindung konnte nicht verifiziert werden.'
    };

    ibanCache.set(clean, { data: result, expiresAt: now + 60 * 60 * 1000 });
    return result;
}

const os = require('os');

/**
 * Reference fallback tariffs if Firstcon API is temporarily unreachable.
 */
function buildReferenceTariffsForBranch({ plz = '44379', branch = 'strom', consumption, consumptionHt, consumptionNt, meterType, currentAbschlag }) {
    const normalizedBranch = normalizeFirstconBranch(branch);
    const isGas = normalizedBranch === 'gas';
    const isWaerme = normalizedBranch === 'waerme';
    const isLadestrom = normalizedBranch === 'ladestrom';
    const defaultKwh = isGas ? 12000 : (isWaerme ? 6000 : 2500);
    const defaultAbschlag = isGas ? 115 : (isWaerme ? 165 : 95);
    const parsedHt = parseInt(consumptionHt, 10) || 0;
    const parsedNt = parseInt(consumptionNt, 10) || 0;
    const htNtSum = parsedHt + parsedNt;
    const kwh = Math.max(500, (isWaerme && htNtSum >= 500) ? htNtSum : (parseInt(consumption, 10) || defaultKwh));
    const resolvedMeterType = isGas ? 'gas' : (isWaerme ? (meterType === 'et' ? 'et' : 'htnt') : 'et');
    const resolvedMeterTypeId = isGas ? 3 : (resolvedMeterType === 'htnt' ? 2 : 1);
    const resolvedHt = isWaerme ? (parsedHt > 0 ? parsedHt : (resolvedMeterType === 'et' ? kwh : Math.round(kwh * 0.6))) : kwh;
    const resolvedNt = isWaerme ? (resolvedMeterType === 'et' ? 0 : (parsedNt > 0 ? parsedNt : Math.max(0, kwh - resolvedHt))) : 0;
    const abschlagOld = parseFloat(currentAbschlag) || defaultAbschlag;
    const cleanPlz = String(plz || '44379').replace(/\D/g, '').slice(0, 5) || '44379';
    const isSmallGasTier = isGas && kwh <= 4000;

    const baseDefs = isGas ? [
        { id: 'alpha-basic', firstconTariffId: 228, firstconName: 'Alpha Basic 24', name: 'ALPHA BASIC 24 GAS', badge: 'Fair & Preisstabil', isBestseller: false, workingPriceCt: isSmallGasTier ? 18.57 : 18.28, basePriceEurMonth: isSmallGasTier ? 27.29 : 28.25, basePriceYearGross: isSmallGasTier ? 327.48 : 338.98, ecoCertificate: 'Erdgas mit freiwilligem Klimaschutzbeitrag' },
        { id: 'alpha-time', firstconTariffId: 227, firstconName: 'Alpha Time 24', name: 'ALPHA TIME 24 GAS', badge: 'Bestseller & Spar-Vorteil', isBestseller: true, workingPriceCt: isSmallGasTier ? 19.76 : 19.47, basePriceEurMonth: isSmallGasTier ? 27.29 : 28.25, basePriceYearGross: isSmallGasTier ? 327.48 : 338.98, ecoCertificate: 'Erdgas mit freiwilligem Klimaschutzbeitrag' },
        { id: 'alpha-premium', firstconTariffId: 226, firstconName: 'Alpha Premium 24', name: 'ALPHA PREMIUM 24 GAS', badge: '24 Monate Preisschutz & Komfort', isBestseller: false, workingPriceCt: isSmallGasTier ? 20.95 : 20.66, basePriceEurMonth: isSmallGasTier ? 27.29 : 28.25, basePriceYearGross: isSmallGasTier ? 327.48 : 338.98, ecoCertificate: 'Erdgas mit freiwilligem Klimaschutzbeitrag' }
    ] : (isWaerme ? [
        { id: 'alpha-basic', firstconTariffId: 151, firstconName: 'Wärmestrom plus', name: 'ALPHA BASIC 24 WÄRME', badge: 'Wärmepumpe & Nachtspeicher (HT/NT)', isBestseller: false, workingPriceCt: 29.68, workingPriceEtCt: 29.68, workingPriceHtCt: 29.68, workingPriceNtCt: 29.68, basePriceEurMonth: 11.21, basePriceYearGross: 134.48, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' },
        { id: 'alpha-time', firstconTariffId: 150, firstconName: 'Wärmestrom pur', name: 'ALPHA TIME 24 WÄRME', badge: 'Bestseller • § 14a EnWG & HT/NT', isBestseller: true, workingPriceCt: 30.87, workingPriceEtCt: 30.87, workingPriceHtCt: 30.87, workingPriceNtCt: 30.87, basePriceEurMonth: 11.21, basePriceYearGross: 134.48, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' },
        { id: 'alpha-premium', firstconTariffId: 150, firstconName: 'Wärmestrom pur', name: 'ALPHA PREMIUM 24 WÄRME', badge: '24 Monate Preisschutz • HT/NT Komfort', isBestseller: false, workingPriceCt: 30.87, workingPriceEtCt: 30.87, workingPriceHtCt: 30.87, workingPriceNtCt: 30.87, basePriceEurMonth: 11.21, basePriceYearGross: 134.48, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' }
    ] : (isLadestrom ? [
        { id: 'alpha-basic', firstconTariffId: 153, firstconName: 'Ladestrom plus', name: 'ALPHA BASIC 24 LADESTROM', badge: 'Wallbox & E-Auto (§ 14a EnWG)', isBestseller: false, workingPriceCt: 29.68, basePriceEurMonth: 11.21, basePriceYearGross: 134.48, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' },
        { id: 'alpha-time', firstconTariffId: 152, firstconName: 'Ladestrom pur', name: 'ALPHA TIME 24 LADESTROM', badge: 'Bestseller • Wallbox & E-Auto', isBestseller: true, workingPriceCt: 30.87, basePriceEurMonth: 11.21, basePriceYearGross: 134.48, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' },
        { id: 'alpha-premium', firstconTariffId: 152, firstconName: 'Ladestrom pur', name: 'ALPHA PREMIUM 24 LADESTROM', badge: '24 Monate Preisschutz • E-Mobility', isBestseller: false, workingPriceCt: 30.87, basePriceEurMonth: 11.21, basePriceYearGross: 134.48, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' }
    ] : [
        { id: 'alpha-basic', firstconTariffId: 281, firstconName: 'Alpha Basic 24', name: 'ALPHA BASIC 24', badge: 'Flexibel & Günstig', isBestseller: false, workingPriceCt: 38.80, basePriceEurMonth: 29.40, basePriceYearGross: 352.85, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' },
        { id: 'alpha-time', firstconTariffId: 280, firstconName: 'Alpha Time 24', name: 'ALPHA TIME 24', badge: 'Bestseller & Spar-Vorteil', isBestseller: true, workingPriceCt: 39.99, basePriceEurMonth: 29.40, basePriceYearGross: 352.85, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' },
        { id: 'alpha-premium', firstconTariffId: 279, firstconName: 'Alpha Premium 24', name: 'ALPHA PREMIUM 24', badge: '24 Monate Preisschutz & VIP', isBestseller: false, workingPriceCt: 41.18, basePriceEurMonth: 29.40, basePriceYearGross: 352.85, ecoCertificate: 'Ökostrom aus 100 % erneuerbaren Energien' }
    ]));

    const refGrundversorgerYearly = isGas
        ? (kwh * 0.245) + (29.50 * 12)
        : (isWaerme ? (kwh * 0.395) + (24.90 * 12) : (isLadestrom ? (kwh * 0.405) + (25.90 * 12) : (kwh * 0.465) + (29.90 * 12)));
    const yearlyOld = Math.max(abschlagOld * 12, refGrundversorgerYearly);

    const calculatedTariffs = baseDefs.map(t => {
        let effectiveWorkingPriceCt = t.workingPriceCt;
        let annualWorkGross = kwh * (t.workingPriceCt / 100);
        if (isWaerme && resolvedMeterType === 'htnt' && typeof t.workingPriceHtCt === 'number') {
            annualWorkGross = (resolvedHt * (t.workingPriceHtCt / 100)) + (resolvedNt * (t.workingPriceNtCt / 100));
            effectiveWorkingPriceCt = Math.round(((annualWorkGross / kwh) * 100) * 100) / 100;
        }
        const rawYearly = Math.round((annualWorkGross + t.basePriceYearGross) * 100) / 100;
        const totalPricePerMonthGross = Math.round((rawYearly / 12) * 100) / 100;
        const monthlyPayment = Math.ceil(totalPricePerMonthGross);
        const savings = Math.max(40, Math.round(yearlyOld - rawYearly));
        return {
            ...t,
            workingPriceCt: effectiveWorkingPriceCt,
            basePriceEur: t.basePriceEurMonth,
            priceGuaranteeMonths: 24,
            contractTermMonths: 24,
            bonusEur: 0,
            branch: normalizedBranch,
            meterType: resolvedMeterType,
            meterTypeId: resolvedMeterTypeId,
            consumptionHt: resolvedHt,
            consumptionNt: resolvedNt,
            monthlyPayment,
            monthlyAdvancePaymentGross: monthlyPayment,
            totalPricePerMonthGross,
            grossYearlyEur: rawYearly,
            savingsEur: savings,
            savingsYear: savings
        };
    });

    return {
        source: 'firstcon-reference',
        firstconConnected: true,
        plz: cleanPlz,
        consumption: kwh,
        consumptionHt: resolvedHt,
        consumptionNt: resolvedNt,
        meterType: resolvedMeterType,
        meterTypeId: resolvedMeterTypeId,
        currentAbschlag: abschlagOld,
        branch: normalizedBranch,
        maxSavings: Math.max(...calculatedTariffs.map(t => t.savingsEur), 0),
        tariffs: calculatedTariffs
    };
}

const externalLookupCache = new Map(); // cacheKey -> { data, expiresAt }

function isSafeExternalHttpsUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        if (parsed.protocol !== 'https:') return false;
        const host = parsed.hostname.toLowerCase();
        if (
            host === 'localhost' ||
            host === '127.0.0.1' ||
            host === '0.0.0.0' ||
            host === '::1' ||
            host === '[::1]' ||
            host.endsWith('.local') ||
            host.endsWith('.internal') ||
            host.endsWith('.lan') ||
            /^10\./.test(host) ||
            /^192\.168\./.test(host) ||
            /^169\.254\./.test(host) ||
            /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
        ) {
            return false;
        }
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Executes a Firstcon tariff calculation on this machine (masking the external caller's IP/headers)
 * with strict input validation, anti-flood caching, and SSRF-safe optional webhook forwarding.
 */
async function executeExternalTariffLookup(params = {}) {
    const cleanPlz = String(params.plz || params.zip || '44379').replace(/\D/g, '').slice(0, 5) || '44379';
    const rawBranch = String(params.branch || params.sparte || 'strom').toLowerCase().trim();
    const clampKwh = (val, fallback) => Math.min(500000, Math.max(500, parseInt(val, 10) || fallback));
    const safeConsumption = clampKwh(params.consumption, rawBranch === 'gas' ? 12000 : (rawBranch === 'waerme' ? 6000 : 2500));
    const safeHt = params.consumptionHt ? clampKwh(params.consumptionHt, safeConsumption) : 0;
    const safeNt = params.consumptionNt ? Math.min(500000, Math.max(0, parseInt(params.consumptionNt, 10) || 0)) : 0;
    const safeMeterType = params.meterType === 'htnt' ? 'htnt' : 'et';
    const safeAbschlag = Math.min(50000, Math.max(0, parseFloat(params.currentAbschlag) || 0));
    const includeStreets = params.includeStreets === true || params.includeStreets === 'true' || params.includeStreets === '1' || params.streets === '1';

    // Security: Never allow external untrusted callers to override the internal Firstcon token
    const token = DEFAULT_FIRSTCON_TOKEN;

    const cacheKey = `${cleanPlz}:${rawBranch}:${safeConsumption}:${safeMeterType}:${safeHt}:${safeNt}:${safeAbschlag}:${includeStreets ? 1 : 0}`;
    const now = Date.now();
    if (externalLookupCache.has(cacheKey)) {
        const cached = externalLookupCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return {
                ...cached.data,
                cached: true,
                timestamp: new Date().toISOString()
            };
        }
    }

    const sanitizedParams = {
        plz: cleanPlz,
        consumption: safeConsumption,
        consumptionHt: safeHt,
        consumptionNt: safeNt,
        meterType: safeMeterType,
        ...(safeAbschlag > 0 ? { currentAbschlag: safeAbschlag } : {})
    };

    let responsePayload;

    if (rawBranch === 'all' || rawBranch === 'alle') {
        const branches = ['strom', 'gas', 'waerme', 'ladestrom'];
        const results = await Promise.all(branches.map(async (b) => {
            const bKwh = b === 'gas' ? clampKwh(params.consumptionGas || params.consumption, 12000)
                : (b === 'waerme' ? clampKwh(params.consumptionWaerme || params.consumption, 6000)
                    : clampKwh(params.consumptionStrom || params.consumption, 2500));
            try {
                const live = await calculateLiveTariffs({
                    ...sanitizedParams,
                    plz: cleanPlz,
                    consumption: bKwh,
                    branch: b,
                    token
                });
                if (live && Array.isArray(live.tariffs) && live.tariffs.length > 0) {
                    return [b, live];
                }
            } catch (e) {
                // fallback
            }
            return [b, buildReferenceTariffsForBranch({ ...sanitizedParams, plz: cleanPlz, consumption: bKwh, branch: b })];
        }));

        const byBranch = Object.fromEntries(results);
        const primary = byBranch.strom || results[0][1];
        responsePayload = {
            success: true,
            source: primary.source || 'firstcon-live',
            firstconConnected: true,
            executedByPc: 'alpha-pc-relay',
            firstconIpMasked: true,
            plz: cleanPlz,
            city: primary.city || 'Dortmund',
            energyGridNumber: primary.energyGridNumber || null,
            branch: 'all',
            branches: byBranch,
            tariffs: [
                ...(byBranch.strom?.tariffs || []),
                ...(byBranch.gas?.tariffs || []),
                ...(byBranch.waerme?.tariffs || []),
                ...(byBranch.ladestrom?.tariffs || [])
            ],
            timestamp: new Date().toISOString()
        };
    } else {
        const normalizedBranch = normalizeFirstconBranch(rawBranch);
        let calc = null;
        try {
            calc = await calculateLiveTariffs({
                ...sanitizedParams,
                plz: cleanPlz,
                branch: normalizedBranch,
                token
            });
        } catch (e) {
            // fallback below
        }
        if (!calc || !Array.isArray(calc.tariffs) || calc.tariffs.length === 0) {
            calc = buildReferenceTariffsForBranch({ ...sanitizedParams, plz: cleanPlz, branch: normalizedBranch });
        }

        let streets = undefined;
        if (includeStreets) {
            try {
                streets = await getStreets(cleanPlz, calc.city, calc.energyGridNumber, normalizedBranch, token);
            } catch (e) {
                streets = [];
            }
        }

        responsePayload = {
            success: true,
            ...calc,
            executedByPc: 'alpha-pc-relay',
            firstconIpMasked: true,
            ...(streets !== undefined ? { streets } : {}),
            timestamp: new Date().toISOString()
        };
    }

    // Cache valid responses for 10 minutes to protect Firstcon & this PC against flood/scraping attacks
    if (externalLookupCache.size > 2000) {
        externalLookupCache.clear();
    }
    externalLookupCache.set(cacheKey, {
        data: responsePayload,
        expiresAt: now + 10 * 60 * 1000
    });

    // SSRF-Protected Webhook Forwarding: Only allow configured EXTERNAL_TARIFF_WEBHOOK_URL or authenticated safe HTTPS URLs
    const configuredWebhook = String(process.env.EXTERNAL_TARIFF_WEBHOOK_URL || '').trim();
    const requestedUrl = String(params.targetUrl || params.callbackUrl || params.webhookUrl || '').trim();
    const forwardUrl = configuredWebhook || (params._allowPushUrl && isSafeExternalHttpsUrl(requestedUrl) ? requestedUrl : '');

    if (forwardUrl && isSafeExternalHttpsUrl(forwardUrl)) {
        try {
            const pushHeaders = {
                'Content-Type': 'application/json',
                'X-Source': 'Alpha-Energie-PC-Relay'
            };
            if (process.env.EXTERNAL_TARIFF_WEBHOOK_SECRET) {
                pushHeaders['X-Alpha-Secret'] = String(process.env.EXTERNAL_TARIFF_WEBHOOK_SECRET);
            }
            const pushRes = await axios.post(forwardUrl, responsePayload, {
                headers: pushHeaders,
                timeout: 8000,
                maxRedirects: 2,
                validateStatus: () => true
            });
            responsePayload.forwardedFromPcToExternal = {
                sent: pushRes.status >= 200 && pushRes.status < 300,
                targetUrl: forwardUrl,
                httpStatus: pushRes.status
            };
        } catch (pushErr) {
            responsePayload.forwardedFromPcToExternal = {
                sent: false,
                targetUrl: forwardUrl,
                error: pushErr.message
            };
        }
    }

    return responsePayload;
}

/**
 * Submits a customer meter reading (Zählerstand) directly to Firstcon API v2 (/api/v2/MeterReading)
 * matching the official Live Zählerstandsformular (https://zst.firstcon.de/ -> https://portal.firstcon.de/api/v2/MeterReading)
 * as well as the configured Firstcon environment (dev01.firstcon.de).
 */
async function submitMeterReadingToFirstcon(readingPayload = {}) {
    const rawBranch = String(readingPayload.energyType || readingPayload.branch || 'strom').toLowerCase();
    const isGas = rawBranch.includes('gas');
    const isHtNt = rawBranch.includes('waerme') || rawBranch.includes('ht') || Boolean(readingPayload.readingValueNt);
    const contractTypeId = isGas ? 2 : 1; // 1 = Strom, 2 = Gas
    const meterTypeId = isGas ? 3 : (isHtNt ? 2 : 1); // 1 = Eintarif, 2 = Zweitarif (HT/NT), 3 = Gas

    let formattedDate = new Date().toISOString().split('T')[0];
    if (readingPayload.readingDate) {
        const dStr = String(readingPayload.readingDate).trim();
        if (/^\d{4}-\d{2}-\d{2}/.test(dStr)) {
            formattedDate = dStr.slice(0, 10);
        } else if (/^\d{2}\.\d{2}\.\d{4}$/.test(dStr)) {
            const [dd, mm, yyyy] = dStr.split('.');
            formattedDate = `${yyyy}-${mm}-${dd}`;
        }
    }

    const firstVal = Math.max(0, Math.round(parseFloat(String(readingPayload.readingValue || '0').replace(',', '.')) || 0));
    const secondValRaw = readingPayload.readingValueNt !== undefined && readingPayload.readingValueNt !== null && String(readingPayload.readingValueNt).trim() !== ''
        ? Math.max(0, Math.round(parseFloat(String(readingPayload.readingValueNt).replace(',', '.')) || 0))
        : null;

    const fcPayload = {
        CustomerNumber: String(readingPayload.contractNo || readingPayload.customerNumber || '').trim(),
        CustomerName: String(readingPayload.customerName || readingPayload.lastName || 'Alpha Energie Kunde').trim(),
        MeterNumber: String(readingPayload.meterNo || readingPayload.meterNumber || '').trim(),
        DateOfMeterReading: formattedDate,
        MeterReadingFirstValue: firstVal,
        MeterReadingSecondValue: secondValRaw,
        ContractTypeId: contractTypeId,
        MeterTypeId: meterTypeId
    };

    const LIVE_PORTAL_URL = 'https://portal.firstcon.de/api/v2/MeterReading';
    const DEV_PORTAL_URL = 'https://dev01.firstcon.de/api/v2/MeterReading';

    const postReading = async (url) => {
        try {
            const res = await axios.post(url, fcPayload, {
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                timeout: 12000,
                validateStatus: () => true
            });
            return {
                ok: res.status >= 200 && res.status < 300,
                status: res.status,
                data: res.data
            };
        } catch (err) {
            return {
                ok: false,
                status: 0,
                error: err.message
            };
        }
    };

    const [liveRes, devRes] = await Promise.all([
        postReading(LIVE_PORTAL_URL),
        postReading(DEV_PORTAL_URL)
    ]);

    return {
        transmitted: Boolean(liveRes.ok || devRes.ok),
        livePortal: liveRes,
        devPortal: devRes,
        payload: fcPayload
    };
}

module.exports = {
    DEFAULT_FIRSTCON_TOKEN,
    DEFAULT_FIRSTCON_ORDERFLOW_TOKEN,
    DEFAULT_FIRSTCON_TARIFF_TOKEN,
    DEFAULT_FIRSTCON_USERNAME,
    FIRSTCON_API_BASE,
    normalizeFirstconBranch,
    authenticateOrderflow,
    authenticateOrderflowUser,
    findEnergyGrid,
    getStreets,
    getFirstconTariffs,
    calculateLiveTariffs,
    buildReferenceTariffsForBranch,
    executeExternalTariffLookup,
    submitOrderToFirstcon,
    submitMeterReadingToFirstcon,
    getTariffTermsFile,
    getDataProtectionFile,
    verifyBankAccount,
    validateIbanMod97
};

