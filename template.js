(function () {
    var defaultGetAction = GetAction;
    var defaultPrepareTemplate = PrepareTemplate;

    GetAction = function () {
        var data = defaultGetAction.apply(this, arguments);
        f5log('Событие: ' + (data && data.Type ? data.Type : '?'));

        if (!HasSettings) { f5log('❌ HasSettings=false, настройки не загружены'); return; }
        if (!TemplateData.Enabled) { f5log('❌ Плагин отключён'); return; }

        switch (data.Type) {
            case "Message":
                VoiceMessageConstruct(data.Data);
                break;
            case "Live":
                VoiceLiveConstruct(data.Data);
                break;
            case "HideMessage":
            case "DeleteMessage":
            case "DeleteLive":
                Decline(data.Data);
                break;
        }
    }

    PrepareTemplate = function () {
        defaultPrepareTemplate.apply(this, arguments);

        vm.$watch('Volume', (newValue) => {
            if (AudioEl == undefined) {
                AudioEl = $("#speech")[0];
                AudioEl.addEventListener('ended', function () {
                    f5log("Окончание воспроизведения.");
                    FinishSpeak();
                });
            }
            if (NotificationEl == undefined) {
                NotificationEl = $("#notification")[0];
                NotificationEl.addEventListener('ended', function () {
                    f5log("Окончание воспроизведения уведомления.");
                });
            }
            AudioEl.volume = newValue / 100;
            NotificationEl.volume = newValue / 100;
        }, { immediate: true });

        vm.$watch('Gain', (newValue) => {
            if (Gain == undefined) return;
            Gain.gain.value = newValue;
        }, { immediate: true });
    }
})();

// ─────────────────────────────────────────────────────────────
//  Визуальный лог (виден прямо в виджете MiniChat)
// ─────────────────────────────────────────────────────────────
function f5log(msg, extra, extra2) {
    var text = msg;
    if (extra !== undefined && typeof extra !== 'boolean') {
        try { text += ' ' + (typeof extra === 'object' ? JSON.stringify(extra) : extra); } catch(e) {}
    }
    if (extra2 !== undefined) {
        try { text += ' ' + (typeof extra2 === 'object' ? JSON.stringify(extra2) : extra2); } catch(e) {}
    }
    var isError = (typeof extra === 'boolean' && extra) || String(msg).indexOf('❌') !== -1;

    var el = document.getElementById('f5log');
    if (el) {
        var line = document.createElement('div');
        line.style.color = isError ? '#f55' : '#0f0';
        line.textContent = new Date().toLocaleTimeString() + ' ' + text;
        el.appendChild(line);
        while (el.children.length > 20) el.removeChild(el.firstChild);
        el.scrollTop = el.scrollHeight;
    }
}

var AudioEl        = undefined;
var NotificationEl = undefined;
var AudioCtx       = undefined;
var Source         = undefined;
var Gain           = undefined;

TemplateData.Volume  = 0;
TemplateData.Enabled = true;

// Очередь: { GUID, message, refAudioPath, refAudioText }
var AudioList = [];

// ─────────────────────────────────────────────────────────────
//  Кэш загруженных референс-аудио: путь → Gradio server path
//  Чтобы не загружать один и тот же файл каждый раз
// ─────────────────────────────────────────────────────────────
var RefAudioCache = {};

// ─────────────────────────────────────────────────────────────
//  Определить референс-аудио для события
// ─────────────────────────────────────────────────────────────
function resolveRef(data) {
    var refAudioPath = TemplateData.RefAudioPath || '';
    var refAudioText = TemplateData.RefAudioText || '';

    var found = TemplateData.UserPairing && TemplateData.UserPairing.find(function (x) {
        return x.NameOrID && (x.NameOrID === data.UserName || x.NameOrID === data.UserID);
    });

    if (!found && data.Type === "Reward") {
        found = TemplateData.RewardPairing && TemplateData.RewardPairing.find(function (x) {
            return x.NameOrAmount && (x.NameOrAmount == data.Name || x.NameOrAmount == data.Amount);
        });
    }

    if (found) {
        if (found.RefAudioPath) refAudioPath = found.RefAudioPath;
        if (found.RefAudioText) refAudioText = found.RefAudioText;
    }

    return { refAudioPath: refAudioPath, refAudioText: refAudioText };
}

// ─────────────────────────────────────────────────────────────
//  Шаг 1: загрузить файл на Gradio-сервер
//  POST /upload → [{ path, url, orig_name, ... }]
//  Кэшируем результат по локальному пути
// ─────────────────────────────────────────────────────────────
function uploadRefAudio(localPath, onDone, onError) {
    if (!localPath) {
        onError(new Error("Не указан путь к референс-аудио"));
        return;
    }

    // Берём из кэша
    if (RefAudioCache[localPath]) {
        onDone(RefAudioCache[localPath]);
        return;
    }

    var base = (TemplateData.GradioURL || 'http://localhost:7860').replace(/\/$/, '');

    // Читаем файл через fetch (file:// или http://) и загружаем на Gradio
    // Gradio принимает multipart/form-data на /upload
    fetch(localPath)
        .then(function (r) {
            if (!r.ok) throw new Error("Не удалось прочитать файл: " + localPath);
            return r.blob();
        })
        .then(function (blob) {
            // Определяем имя файла из пути
            var fileName = localPath.replace(/\\/g, '/').split('/').pop() || 'reference.wav';
            var formData = new FormData();
            formData.append('files', blob, fileName);

            return fetch(base + '/gradio_api/upload', {
                method: 'POST',
                body: formData
            });
        })
        .then(function (r) {
            if (!r.ok) throw new Error("Ошибка загрузки на Gradio: HTTP " + r.status);
            return r.json();
        })
        .then(function (json) {
            // Gradio возвращает массив: [{ path, url, orig_name, size, mime_type }]
            var uploaded = Array.isArray(json) ? json[0] : json;
            if (!uploaded || !uploaded.path) throw new Error("Gradio не вернул path");
            f5log("Файл загружен на сервер:", uploaded.path);
            RefAudioCache[localPath] = uploaded;
            onDone(uploaded);
        })
        .catch(function (err) {
            f5log("❌ Ошибка загрузки файла:", err);
            onError(err);
        });
}

// ─────────────────────────────────────────────────────────────
//  Шаг 2: вызвать /call/basic_tts и получить аудио через SSE
//
//  basic_tts принимает 9 параметров:
//  [ref_audio_input, ref_text_input, gen_text_input,
//   remove_silence, randomize_seed, seed_input,
//   cross_fade_duration_slider, nfe_slider, speed_slider]
//
//  ref_audio_input — объект FileData { path, meta: { _type: "gradio.FileData" } }
//  Ответ complete: [audioFileData, spectrogramFileData, ref_text, seed]
// ─────────────────────────────────────────────────────────────
function callBasicTTS(item, uploadedRef, onSuccess, onError) {
    var base    = (TemplateData.GradioURL || 'http://localhost:7860').replace(/\/$/, '');
    var postURL = base + '/gradio_api/call/basic_tts';

    var refAudioData = {
        path: uploadedRef.path,
        url:  uploadedRef.url  || null,
        orig_name: uploadedRef.orig_name || null,
        size: uploadedRef.size || null,
        mime_type: uploadedRef.mime_type || null,
        meta: { "_type": "gradio.FileData" }
    };

    var payload = {
        data: [
            refAudioData,                              // ref_audio_input
            item.refAudioText || "",                   // ref_text_input (пусто → Whisper)
            item.message,                              // gen_text_input
            TemplateData.RemoveSilence || false,       // remove_silence
            true,                                      // randomize_seed
            0,                                         // seed_input
            0.15,                                      // cross_fade_duration_slider
            32,                                        // nfe_slider
            1.0                                        // speed_slider
        ]
    };

    f5log("POST basic_tts:", item.message);

    fetch(postURL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })
    .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
    })
    .then(function (json) {
        var eventId = json.event_id;
        if (!eventId) throw new Error("Нет event_id");

        f5log("event_id:", eventId);

        var sseURL  = base + '/gradio_api/call/basic_tts/' + eventId;
        var evtSrc  = new EventSource(sseURL);
        var timeout = setTimeout(function () {
            evtSrc.close();
            onError(new Error("Таймаут 120с"));
        }, 120000);

        function cleanup() { clearTimeout(timeout); evtSrc.close(); }

        evtSrc.addEventListener('complete', function (e) {
            cleanup();
            try {
                var result = JSON.parse(e.data);
                // result[0] — FileData аудио
                var audioData = result[0];
                var audioURL;

                if (typeof audioData === 'string') {
                    // Старый Gradio: просто путь
                    audioURL = base + '/gradio_api/file=' + audioData;
                } else if (audioData && audioData.url) {
                    // url уже абсолютный или относительный
                    audioURL = audioData.url.startsWith('http')
                        ? audioData.url
                        : base + audioData.url;
                } else if (audioData && audioData.path) {
                    audioURL = base + '/gradio_api/file=' + audioData.path;
                } else {
                    throw new Error("Нет URL аудио в ответе");
                }

                // Если транскрипция была пуста — Gradio её заполнит, обновим кэш не нужно
                f5log("Аудио:", audioURL);
                onSuccess(audioURL);
            } catch (err) {
                f5log("❌ Ошибка разбора complete:", err, e.data);
                onError(err);
            }
        });

        evtSrc.addEventListener('error', function (e) {
            cleanup();
            onError(new Error(e.data || 'SSE error'));
        });
    })
    .catch(function (err) {
        f5log("❌ Ошибка запроса basic_tts:", err);
        onError(err);
    });
}

// ─────────────────────────────────────────────────────────────
//  Основной flow: загрузить файл → синтез → воспроизвести
// ─────────────────────────────────────────────────────────────
function GetSpeech(data, message) {
    if (!TemplateData.Enabled) return;

    var ref  = resolveRef(data);
    var item = { GUID: data.GUID, message: message,
                 refAudioPath: ref.refAudioPath, refAudioText: ref.refAudioText };

    if (!TemplateData.MessageQueue) {
        PlaySpeak(item);
    } else {
        var wasEmpty = AudioList.length === 0;
        AudioList.push(item);
        if (wasEmpty) PlaySpeak(item);
    }
}

function PlaySpeak(item) {
    setTimeout(function () {

        uploadRefAudio(item.refAudioPath, function (uploaded) {

            callBasicTTS(item, uploaded, function (audioURL) {
                InitAudioContext();
                AudioEl.src            = audioURL;
                AudioEl.playbackRate   = TemplateData.PlaybackRate / 100;
                AudioEl.preservesPitch = TemplateData.PreservesPitch;

                var promise = AudioEl.play();
                if (promise !== undefined) {
                    promise.then(function () {
                        f5log("Воспроизведение начато.");
                    }).catch(function (err) {
                        f5log("❌ Ошибка воспроизведения:", err);
                        FinishSpeak();
                    });
                }
            }, function (err) {
                f5log("❌ Ошибка TTS, пропуск:", err);
                FinishSpeak();
            });

        }, function (err) {
            f5log("❌ Ошибка загрузки референса, пропуск:", err);
            FinishSpeak();
        });

    }, TemplateData.BeforeMessagePauseTime * 1000);
}

function FinishSpeak() {
    setTimeout(function () {
        AudioList.shift();
        if (TemplateData.MessageQueue && AudioList.length > 0) {
            PlaySpeak(AudioList[0]);
        }
    }, TemplateData.MessagePauseTime * 1000);
}

function Decline(data) {
    AudioList = AudioList.filter(function (item, index) {
        if (data.GUID === item.GUID) {
            if (index === 0) {
                AudioEl.pause();
                AudioEl.currentTime = 0;
                FinishSpeak();
                return true;
            }
            return false;
        }
        return true;
    });
}

// ─────────────────────────────────────────────────────────────
//  Конструктор сообщений чата
// ─────────────────────────────────────────────────────────────
function VoiceMessageConstruct(data) {
    f5log('VoiceMessage от: ' + data.UserName + ' | SpeakAll=' + TemplateData.SpeakAll);
    if (!containsOnlyAllowedFlags(data.Flags.Filters, ['Command'])) { f5log('❌ Флаги не прошли фильтр'); return; }

    var message = '';
    var MKCount = 0;
    var MK = data.MessageKit;

    if (TemplateData.SoundNotification) SoundNotification();

    if (!TemplateData.SpeakAll) {
        var reply       = data.Reply && TemplateData.SpeakReply;
        var highlighted = (data.Meta.Highlighted != undefined && data.Meta.Highlighted) && TemplateData.SpeakSelected;
        var subscriber  = TemplateData.SpeakSubscribers && !!data.Roles?.includes('Subscriber');
        var VIPs        = TemplateData.SpeakVIPs        && !!data.Roles?.includes('VIP');
        var moderator   = TemplateData.SpeakModerators  && (
            !!data.Roles?.includes('Owner')     ||
            !!data.Roles?.includes('Moderator') ||
            !!data.Roles?.includes('Supermod')  ||
            !!data.Roles?.includes('Editor')
        );
        if (!reply && !highlighted && !subscriber && !VIPs && !moderator) return;
    }

    if (hasMatchingKeyword(TemplateData.BlackListText, data.UserName)) return;
    if (hasMatchingKeyword(TemplateData.PhrasesText, MK)) return;
    if (TemplateData.WhiteListText && !hasMatchingKeyword(TemplateData.WhiteListText, data.UserName)) return;

    if (TemplateData.UseKeywords) {
        var words = TemplateData.Keywords.splitNoSpaces(' ');
        if (!words.some(function (w) { return findKeyword(MK, w, TemplateData.RemoveKeywords); })) return;
    }

    if (TemplateData.SpeakUserName) message += data.UserName + ',';

    for (var i = 0; i < MK.length; i++) {
        switch (MK[i].Type) {
            case 'Emoticon':
                if (TemplateData.SpeakEmoticons) message += MK[i].Data.Text;
                MKCount++; break;
            case 'URL': case 'Image':
                if (TemplateData.SpeakLinks) message += MK[i].Data.Text;
                MKCount++; break;
            case 'Sticker': break;
            default:
                message += MK[i].Data.Text; MKCount++; break;
        }
    }

    if (MKCount === 0 || !message.trim()) return;

    if (TemplateData.WordIgnoring) {
        TemplateData.WordIgnoring.splitNoSpaces([' ', '\n', '\r', ',']).forEach(function (w) {
            message = message.replace(new RegExp(escapeRegExp(w), "ig"), '');
        });
    }

    message = message.replace(/\s+/g, ' ').trim();
    if (message.length > TemplateData.VoiceTextLimit) {
        if (TemplateData.SkipVoiceTextLimit) return;
        message = limitStr(message, TemplateData.VoiceTextLimit);
    }
    if (message.length > 0) {
        message = replaceText(message, TemplateData.TextReplacements);
        f5log("Синтез:", message);
        GetSpeech(data, message);
    }
}

// ─────────────────────────────────────────────────────────────
//  Конструктор Live-событий
// ─────────────────────────────────────────────────────────────
function VoiceLiveConstruct(data) {
    var message = '';
    if (!data.UserName) data.UserName = "Аноним";

    if      (data.Type === "Follow"          && TemplateData.SpeakFollow)       message = TemplateData.FormatFollowMessage.format(data);
    else if (data.Type === "Subscription"    && TemplateData.SpeakSubscription) message = TemplateData.FormatSubscriptionMessage.format(data);
    else if (data.Type === "Donation"        && TemplateData.SpeakDonation)     message = data.Message ? TemplateData.FormatDonationWithMessageMessage.format(data) : TemplateData.FormatDonationMessage.format(data);
    else if (data.Type === "Reward"          && TemplateData.SpeakReward && data.Amount >= TemplateData.MinRewardAmount) {
        if (TemplateData.OnlyRewardPairing) {
            var f = TemplateData.RewardPairing.find(function (x) { return x.NameOrAmount == data.Name || x.NameOrAmount == data.Amount; });
            if (!f) return;
        }
        message = data.Message ? TemplateData.FormatRewardWithMessageMessage.format(data) : TemplateData.FormatRewardMessage.format(data);
    }
    else if (data.Type === "Support"         && TemplateData.SpeakSupport && data.Amount >= TemplateData.MinSupportAmount) message = TemplateData.FormatSupportMessage.format(data);
    else if (data.Type === "Raid"            && TemplateData.SpeakRaid && (data.Viewers >= TemplateData.MinRaidViewers || data.Viewers == null)) message = TemplateData.FormatRaidMessage.format(data);
    else if (data.Type === "Host"            && TemplateData.SpeakHost)          message = TemplateData.FormatHostMessage.format(data);
    else if (data.Type === "GiftSubscription"&& TemplateData.SpeakGiftSubscription) {
        if (data.GiftType !== "Community" && data.GiftType !== "Individual") return;
        data.RecipientUserName = data.Recipient?.UserName ?? '';
        message = TemplateData.FormatGiftSubscriptionMessage.format(data);
    }
    else return;

    if (TemplateData.SoundNotification) SoundNotification();
    if (!message.trim()) return;

    message = message.replace(/\s+/g, ' ').trim();
    if (message.length > TemplateData.VoiceTextLimit) {
        if (TemplateData.SkipVoiceTextLimit) return;
        message = limitStr(message, TemplateData.VoiceTextLimit);
    }
    if (message.length > 0) {
        message = replaceText(message, TemplateData.TextReplacements);
        GetSpeech(data, message);
    }
}

function SoundNotification() {
    NotificationEl.src = 'notification.mp3';
    var p = NotificationEl.play();
    if (p !== undefined) p.catch(function () {});
}

function InitAudioContext() {
    if (AudioEl != undefined && AudioCtx == undefined) {
        AudioCtx = new AudioContext();
        Source   = AudioCtx.createMediaElementSource(AudioEl);
        Gain     = AudioCtx.createGain();
        Gain.gain.value = TemplateData.Gain;
        Source.connect(Gain);
        Gain.connect(AudioCtx.destination);
    } else if (AudioCtx && AudioCtx.state === "suspended") {
        AudioCtx.resume();
    }
}

function limitStr(str, n) { return str.substr(0, n); }
