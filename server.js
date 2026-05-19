require('dotenv').config();
const express  = require('express');
const axios    = require('axios');
const path     = require('path');
const session  = require('express-session');
const bcrypt   = require('bcryptjs');
const mongoose = require('mongoose');

const app  = express();
const PORT = process.env.PORT || 5000;


const MONGO_URI        = process.env.MONGO_URI;
const OPEN_TRIPMAP_KEY = process.env.OPEN_TRIPMAP_KEY;
const OTM_BASE         = 'https://api.opentripmap.com/0.1/en/places';

mongoose.connect(MONGO_URI)
    .then(() => console.log('✅ MongoDB Connected → cityGuideDB'))
    .catch(err => console.error('❌ MongoDB Error:', err.message));

const userSchema = new mongoose.Schema({
    email:    { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    createdAt:{ type: Date, default: Date.now }
});
const User = mongoose.model('User', userSchema);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(__dirname));
app.use(session({
    secret: process.env.SESSION_SECRET || 'appguide-secret-2026',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 24 }
}));

function requireLogin(req, res, next) {
    if (req.session && req.session.user) return next();
    res.redirect('/?error=Please+login+first');
}

app.get('/',              (req, res) => res.sendFile(path.join(__dirname, 'Login.html')));
app.get('/signup',        (req, res) => res.sendFile(path.join(__dirname, 'SignUp.html')));
app.get('/main',          requireLogin, (req, res) => res.sendFile(path.join(__dirname, 'main.html')));
app.get('/city/:cityName',requireLogin, (req, res) => res.sendFile(path.join(__dirname, 'city.html')));

app.post('/api/signup', async (req, res) => {
    const { username, password, confirm_password_client_only } = req.body;
    const email = username?.trim().toLowerCase();
    if (!email || !password)
        return res.redirect('/signup?error=Email+and+password+are+required');
    if (password !== confirm_password_client_only)
        return res.redirect('/signup?error=Passwords+do+not+match');
    try {
        if (await User.findOne({ email }))
            return res.redirect('/signup?error=Email+already+registered');
        await User.create({ email, password: await bcrypt.hash(password, 10) });
        console.log(`✅ Registered: ${email}`);
        res.redirect('/?success=Account+created!+Please+login');
    } catch (err) {
        res.redirect('/signup?error=Something+went+wrong');
    }
});

app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    const email = username?.trim().toLowerCase();
    try {
        const user = await User.findOne({ email });
        if (user && await bcrypt.compare(password, user.password)) {
            req.session.user   = user.email;
            req.session.userId = user._id.toString();
            console.log(`🔐 Login: ${email}`);
            return res.redirect('/main');
        }
        res.redirect('/?error=Invalid+email+or+password');
    } catch (err) {
        res.redirect('/?error=Something+went+wrong');
    }
});

app.get('/logout', (req, res) => {
    req.session.destroy();
    res.redirect('/');
});


async function getPlacePhoto(placeName, cityName) {
   
    try {
        const wikiTitle = encodeURIComponent(placeName.replace(/ /g, '_'));
        const resp = await axios.get(
            `https://en.wikipedia.org/api/rest_v1/page/summary/${wikiTitle}`,
            { headers: { 'User-Agent': 'AppGuide/1.0' }, timeout: 5000 }
        );
        if (resp.data?.thumbnail?.source) {
            return resp.data.thumbnail.source;
        }
    } catch (_) {}

    const query = encodeURIComponent(`${placeName} ${cityName} tourist`);
    return `https://source.unsplash.com/400x250/?${query}`;
}


app.get('/api/get-city/:cityName', requireLogin, async (req, res) => {
    const cityName = req.params.cityName.trim();

    if (!OPEN_TRIPMAP_KEY) {
        return res.status(500).json({ error: 'OPEN_TRIPMAP_KEY not set in .env', places: [] });
    }

    try {
        
        console.log(`🔍 Searching city: ${cityName}`);
        const geoResp = await axios.get(`${OTM_BASE}/geoname`, {
            params: { name: cityName, apikey: OPEN_TRIPMAP_KEY },
            timeout: 10000
        });
        const geoData = geoResp.data;

        if (!geoData.lat || !geoData.lon) {
            return res.json({ places: [], error: `City "${cityName}" not found.` });
        }

        const { lat, lon } = geoData;
        console.log(`📍 ${cityName} → lat:${lat}, lon:${lon}`);

        const radiusResp = await axios.get(`${OTM_BASE}/radius`, {
            params: {
                radius:  10000,         
                lon:     lon,
                lat:     lat,
                kinds:   'interesting_places,cultural,historic,architecture,natural,religion,tourist_facilities',
                rate:    3,             
                limit:   30,            
                format:  'json',
                apikey:  OPEN_TRIPMAP_KEY
            },
            timeout: 15000
        });

        let placesList = radiusResp.data;

       
        if (!Array.isArray(placesList) || placesList.length < 5) {
            console.log(`ℹ️  rate=3 gave ${placesList?.length || 0} results, trying rate=2...`);
            const fallbackResp = await axios.get(`${OTM_BASE}/radius`, {
                params: {
                    radius:  10000,
                    lon:     lon,
                    lat:     lat,
                    kinds:   'interesting_places,cultural,historic,architecture,natural,religion,tourist_facilities',
                    rate:    2,
                    limit:   30,
                    format:  'json',
                    apikey:  OPEN_TRIPMAP_KEY
                },
                timeout: 15000
            });
            placesList = fallbackResp.data;
        }

        if (!Array.isArray(placesList) || placesList.length === 0) {
            return res.json({ places: [] });
        }

        console.log(`🗺️  ${placesList.length} candidate places found near ${cityName}`);

        
        const results  = [];
        const promises = placesList.slice(0, 25).map(async (place) => {
            const xid = place.xid;
            if (!xid) return null;

            try {
                const detailResp = await axios.get(`${OTM_BASE}/${xid}`, {
                    params: { apikey: OPEN_TRIPMAP_KEY },
                    timeout: 8000
                });
                const detail = detailResp.data;

                
                const name = (detail.name || place.name || '').trim();
                if (!name) return null;

                
                const addr    = detail.address || {};
                const addrStr = [
                    addr.road,
                    addr.suburb,
                    addr.city || addr.town || addr.village || cityName
                ].filter(Boolean).join(', ') || cityName;

                
                let image = '';

                
                if (detail.preview?.source) {
                    image = detail.preview.source;
                } else {
                    
                    image = await getPlacePhoto(name, cityName);
                }

                
                const rateMap = { 1: '3.0', 2: '4.0', 3: '4.8' };
                const rating  = rateMap[parseInt(place.rate)] || '3.5';

                
                const description = detail.wikipedia_extracts?.text
                    ? detail.wikipedia_extracts.text.substring(0, 150) + '...'
                    : `One of the top tourist attractions in ${cityName}.`;

               
                const kinds = (detail.kinds || place.kinds || '')
                    .split(',')[0]
                    .replace(/_/g, ' ')
                    .replace(/\b\w/g, c => c.toUpperCase());

                return { name, address: addrStr, image, rating, description, kinds };

            } catch (err) {
                console.warn(`⚠️  Skipping xid ${xid}: ${err.message}`);
                return null;
            }
        });

        const rawResults = await Promise.all(promises);

        const places = rawResults.filter(Boolean).slice(0, 10);

        console.log(`✅ Returning TOP ${places.length} places for "${cityName}"`);
        return res.json({ places, city: cityName });

    } catch (err) {
        console.error('❌ /api/get-city error:', err.message);
        return res.status(500).json({ error: err.message, places: [] });
    }
});

app.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════════════════════╗
║   🌍  APP Guide — City Tourist Guide                 ║
║   →   http://localhost:${PORT}                         ║
║   →   MongoDB  : ${MONGO_URI        ? '✅ MONGO_URI loaded        ' : '❌ MONGO_URI not set       '}  ║
║   →   OTM Key  : ${OPEN_TRIPMAP_KEY ? '✅ OPEN_TRIPMAP_KEY loaded ' : '❌ OPEN_TRIPMAP_KEY not set'}  ║
╚══════════════════════════════════════════════════════╝
    `);
});