// Weather via Open-Meteo (free, no API key).
let timer = null;
let last = null;

async function geocode(query) {
  const url = 'https://geocoding-api.open-meteo.com/v1/search?count=6&language=en&format=json&name=' + encodeURIComponent(query);
  const r = await fetch(url);
  if (!r.ok) throw new Error('City search failed');
  const j = await r.json();
  return (j.results || []).map((x) => ({
    name: x.name, region: [x.admin1, x.country].filter(Boolean).join(', '),
    lat: x.latitude, lon: x.longitude,
  }));
}

async function fetchWeather(w) {
  if (w.lat == null || w.lon == null) return null;
  const f = w.units === 'f';
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + w.lat + '&longitude=' + w.lon +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day,precipitation' +
    '&hourly=temperature_2m,weather_code,precipitation_probability&forecast_hours=12' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset' +
    '&forecast_days=7&timezone=auto' + (f ? '&temperature_unit=fahrenheit&wind_speed_unit=mph' : '');
  const r = await fetch(url);
  if (!r.ok) throw new Error('Weather request failed');
  const j = await r.json();
  return {
    city: w.city, units: f ? 'f' : 'c', windUnit: f ? 'mph' : 'km/h', updated: Date.now(),
    current: {
      temp: j.current.temperature_2m, feels: j.current.apparent_temperature, humidity: j.current.relative_humidity_2m,
      code: j.current.weather_code, wind: j.current.wind_speed_10m, isDay: !!j.current.is_day, precip: j.current.precipitation,
    },
    hourly: j.hourly.time.map((t, i) => ({ time: t, temp: j.hourly.temperature_2m[i], code: j.hourly.weather_code[i], rain: j.hourly.precipitation_probability[i] })),
    daily: j.daily.time.map((t, i) => ({
      date: t, code: j.daily.weather_code[i], max: j.daily.temperature_2m_max[i], min: j.daily.temperature_2m_min[i],
      rain: j.daily.precipitation_probability_max[i], sunrise: j.daily.sunrise[i], sunset: j.daily.sunset[i],
    })),
  };
}

function start(getSettings, onData) {
  stop();
  const tick = async () => {
    try {
      const d = await fetchWeather(getSettings());
      last = d;
      onData(d);
    } catch (e) {
      if (last) onData({ ...last, stale: true });
    }
  };
  tick();
  timer = setInterval(tick, 10 * 60 * 1000);
}

function stop() { clearInterval(timer); timer = null; }

module.exports = { geocode, start, stop, last: () => last };
