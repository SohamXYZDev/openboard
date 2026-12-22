(function () {
  const STORAGE_KEY = 'ob_draft_fx_v1';
  const ROUND_SIZE = 10;

  const state = {
    xp: 0,
    bestStreak: 0,
    streak: 0,
    soundEnabled: true,
    roundCount: 0,
    roundCorrect: 0,
    roundXp: 0,
    roundBestStreak: 0,
    graded: false,
  };

  let audioCtx = null;

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (typeof parsed.xp === 'number') state.xp = parsed.xp;
      if (typeof parsed.bestStreak === 'number') state.bestStreak = parsed.bestStreak;
      if (typeof parsed.soundEnabled === 'boolean') state.soundEnabled = parsed.soundEnabled;
    } catch (_) {}
  }

  function saveState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          xp: state.xp,
          bestStreak: state.bestStreak,
          soundEnabled: state.soundEnabled,
        })
      );
    } catch (_) {}
  }

  function ensureAudio() {
    if (!state.soundEnabled) return null;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playTone(freq, offset, duration, type = 'sine', peak = 0.08) {
    const ctx = ensureAudio();
    if (!ctx) return;
    const now = ctx.currentTime + offset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peak, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  function playCorrectChime() {
    playTone(523.25, 0, 0.14, 'sine', 0.08);
    playTone(659.25, 0.08, 0.2, 'sine', 0.09);
  }

  function playWrongTone() {
    playTone(220, 0, 0.14, 'triangle', 0.07);
    playTone(174.61, 0.09, 0.2, 'triangle', 0.07);
  }

  function playRoundArpeggio() {
    playTone(523.25, 0, 0.14, 'sine', 0.07);
    playTone(659.25, 0.09, 0.14, 'sine', 0.07);
    playTone(783.99, 0.18, 0.16, 'sine', 0.08);
    playTone(1046.5, 0.28, 0.28, 'sine', 0.09);
  }

  function spawnXpFloat(targetEl, text) {
    if (!targetEl) return;
    const rect = targetEl.getBoundingClientRect();
    const tag = document.createElement('span');
    tag.className = 'ob-xp-float';
    tag.textContent = text;
    tag.style.left = `${Math.max(16, rect.right - 96)}px`;
    tag.style.top = `${Math.max(12, rect.top - 10)}px`;
    document.body.appendChild(tag);
    setTimeout(() => tag.remove(), 700);
  }

  function spawnParticleBurst(targetEl) {
    if (!targetEl) return;
    const rect = targetEl.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const burst = document.createElement('div');
    burst.className = 'ob-particle-burst';
    burst.style.left = `${rect.left + rect.width / 2}px`;
    burst.style.top = `${rect.top + rect.height / 2}px`;
    const palette = ['#18bc42', '#1d5fbf', '#1a1a1a', '#18bc42'];
    for (let i = 0; i < 8; i += 1) {
      const angle = (Math.PI * 2 * i) / 8;
      const dist = 24 + (i % 2) * 10;
      const dot = document.createElement('span');
      dot.className = 'ob-particle-dot';
      dot.style.backgroundColor = palette[i % palette.length];
      dot.style.setProperty('--tx', `${Math.round(Math.cos(angle) * dist)}px`);
      dot.style.setProperty('--ty', `${Math.round(Math.sin(angle) * dist)}px`);
      burst.appendChild(dot);
    }
    document.body.appendChild(burst);
    setTimeout(() => burst.remove(), 520);
  }

  function animateCounter(el, target, prefix = '', suffix = '', duration = 480) {
    if (!el) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || target === 0) {
      el.textContent = `${prefix}${target}${suffix}`;
      return;
    }
    const start = performance.now();
    function tick(now) {
      const t = Math.min((now - start) / duration, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = `${prefix}${Math.round(target * eased)}${suffix}`;
      if (t < 1) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  function createSvgIcon(isCorrect) {
    if (isCorrect) {
      return '<svg width="16" height="16" viewBox="0 0 18 18" fill="none"><path class="ob-svg-stroke" d="M4.25 9.5L7.5 12.75L13.75 5.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    return '<svg width="16" height="16" viewBox="0 0 18 18" fill="none"><path class="ob-svg-stroke" d="M5 5L13 13M13 5L5 13" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  }

  function init() {
    loadState();

    const xpCounter = document.getElementById('ob-xp-counter');
    const progressTrack = document.querySelector('.ob-progress-track');
    const progressFill = document.getElementById('ob-progress-fill');
    const progressLabel = document.getElementById('ob-progress-label');
    const comboBadge = document.getElementById('ob-combo-badge');
    const soundBtn = document.getElementById('ob-sound-toggle');

    const sheet = document.getElementById('ob-feedback-sheet');
    const sheetIcon = document.getElementById('ob-feedback-icon');
    const sheetTitle = document.getElementById('ob-feedback-title');
    const sheetXp = document.getElementById('ob-feedback-xp');
    const sheetCombo = document.getElementById('ob-feedback-combo');
    const sheetSummary = document.getElementById('ob-feedback-summary');
    const btnExplain = document.getElementById('ob-btn-explain');
    const btnContinue = document.getElementById('ob-btn-continue');

    const roundModal = document.getElementById('ob-round-modal');
    const roundHeader = document.getElementById('ob-round-header');
    const roundAcc = document.getElementById('ob-round-acc');
    const roundXp = document.getElementById('ob-round-xp');
    const roundStreak = document.getElementById('ob-round-streak');
    const btnNextRound = document.getElementById('ob-btn-next-round');

    const optionsContainer = document.getElementById('options-container');
    const sprFeedback = document.getElementById('spr-feedback');
    const rationaleCard = document.getElementById('rationale-card');
    const rationaleContent = document.getElementById('rationale-content');
    const rationaleBadge = document.getElementById('rationale-result-badge');
    const streakCounter = document.getElementById('streak-counter');
    const promptPanel = document.getElementById('prompt-panel');

    function renderStrip() {
      if (xpCounter) xpCounter.textContent = String(state.xp);
      const ratio = Math.min(state.roundCount / ROUND_SIZE, 1);
      if (progressFill) progressFill.style.transform = `scaleX(${ratio})`;
      if (progressLabel) progressLabel.textContent = `${state.roundCount}/${ROUND_SIZE}`;
      if (progressTrack) progressTrack.setAttribute('aria-valuenow', String(state.roundCount));
      if (comboBadge) {
        if (state.streak >= 2) {
          comboBadge.textContent = `${state.streak}x`;
          comboBadge.classList.remove('hidden');
        } else {
          comboBadge.classList.add('hidden');
        }
      }
      if (soundBtn) {
        soundBtn.textContent = state.soundEnabled ? 'Sound: On' : 'Sound: Off';
        soundBtn.setAttribute('aria-pressed', state.soundEnabled ? 'true' : 'false');
      }
    }

    function hideSheet() {
      if (!sheet) return;
      sheet.classList.add('hidden');
      sheet.classList.remove('is-positive', 'is-negative');
    }

    function triggerNextQuestion() {
      const desktopAction = document.getElementById('btn-action');
      const mobileAction = document.getElementById('btn-mobile-action');
      const isMobile = window.matchMedia('(max-width: 768px)').matches;
      const target = isMobile && mobileAction ? mobileAction : desktopAction;
      if (target && !target.disabled) {
        target.click();
      } else if (desktopAction && !desktopAction.disabled) {
        desktopAction.click();
      }
    }

    function showRoundModal() {
      hideSheet();
      if (!roundModal) return;
      roundModal.classList.remove('hidden');
      const acc = Math.round((state.roundCorrect / ROUND_SIZE) * 100);
      animateCounter(roundAcc, acc, '', '%');
      animateCounter(roundXp, state.roundXp, '+', '');
      if (roundStreak) roundStreak.textContent = String(state.roundBestStreak);
      spawnParticleBurst(roundHeader);
      playRoundArpeggio();
    }

    function handleGraded(isCorrect) {
      if (state.graded) return;
      state.graded = true;

      state.roundCount += 1;
      let earnedXp = 0;

      if (isCorrect) {
        state.streak += 1;
        if (state.streak > state.bestStreak) state.bestStreak = state.streak;
        state.roundCorrect += 1;
        state.roundBestStreak = Math.max(state.roundBestStreak, state.streak);
        earnedXp = 10 + Math.min(state.streak - 1, 5) * 2;
        state.xp += earnedXp;
        state.roundXp += earnedXp;
        playCorrectChime();
      } else {
        state.streak = 0;
        playWrongTone();
      }

      saveState();
      renderStrip();

      if (xpCounter && isCorrect) {
        xpCounter.classList.remove('is-popping');
        void xpCounter.offsetWidth;
        xpCounter.classList.add('is-popping');
      }

      if (isCorrect) {
        const anchor =
          optionsContainer?.querySelector('.option-card.selected, .option-card.correct') ||
          document.getElementById('spr-input');
        const label = state.streak >= 2 ? `+${earnedXp} XP · ${state.streak}x` : `+${earnedXp} XP`;
        spawnXpFloat(anchor, label);
        if (state.streak >= 3) {
          spawnParticleBurst(progressTrack || xpCounter);
        }
      } else if (promptPanel) {
        promptPanel.classList.remove('ob-shake');
        void promptPanel.offsetWidth;
        promptPanel.classList.add('ob-shake');
      }

      if (sheet) {
        if (sheetIcon) {
          sheetIcon.innerHTML = createSvgIcon(isCorrect);
          sheetIcon.className = `ob-feedback-icon ${isCorrect ? 'is-positive' : 'is-negative'}`;
        }
        if (sheetTitle) {
          sheetTitle.textContent = isCorrect ? 'Correct' : 'Incorrect';
        }
        if (sheetXp) {
          if (earnedXp > 0) {
            sheetXp.textContent = `+${earnedXp} XP`;
            sheetXp.classList.remove('hidden');
          } else {
            sheetXp.classList.add('hidden');
          }
        }
        if (sheetCombo) {
          if (state.streak >= 2) {
            sheetCombo.textContent = `${state.streak}x Combo`;
            sheetCombo.classList.remove('hidden');
          } else {
            sheetCombo.classList.add('hidden');
          }
        }
        if (sheetSummary) {
          const rawText = (rationaleContent?.textContent || '').replace(/\s+/g, ' ').trim();
          const firstSentence = rawText.split(/(?<=[.!?])\s+/)[0] || '';
          sheetSummary.textContent =
            firstSentence.slice(0, 150) ||
            (isCorrect ? 'Nice work. Continue to the next question.' : 'Review the official explanation.');
        }
        if (btnContinue) {
          btnContinue.textContent = state.roundCount >= ROUND_SIZE ? 'View Summary' : 'Continue';
        }
        sheet.classList.remove('is-positive', 'is-negative', 'hidden');
        sheet.classList.add(isCorrect ? 'is-positive' : 'is-negative');
      }
    }

    function checkGradedState() {
      if (state.graded) return;
      if (rationaleCard && !rationaleCard.classList.contains('hidden')) {
        const isCorrect =
          rationaleBadge?.classList.contains('correct') ||
          Boolean(optionsContainer?.querySelector('.option-card.correct') && !optionsContainer?.querySelector('.option-card.wrong')) ||
          Boolean(sprFeedback?.classList.contains('correct'));
        handleGraded(isCorrect);
        return;
      }
      if (sprFeedback && !sprFeedback.classList.contains('hidden')) {
        if (sprFeedback.classList.contains('correct')) handleGraded(true);
        else if (sprFeedback.classList.contains('wrong')) handleGraded(false);
      }
    }

    if (optionsContainer) {
      const optObserver = new MutationObserver(() => {
        const cards = optionsContainer.querySelectorAll('.option-card');
        if (cards.length > 0 && !optionsContainer.querySelector('.option-card.correct, .option-card.wrong')) {
          state.graded = false;
          hideSheet();
          cards.forEach((card, idx) => {
            if (!card.classList.contains('ob-option-enter')) {
              card.style.animationDelay = `${idx * 35}ms`;
              card.classList.add('ob-option-enter');
            }
          });
        }
        checkGradedState();
      });
      optObserver.observe(optionsContainer, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }

    if (rationaleCard) {
      const ratObserver = new MutationObserver(() => {
        if (rationaleCard.classList.contains('hidden')) {
          state.graded = false;
          hideSheet();
        } else {
          checkGradedState();
        }
      });
      ratObserver.observe(rationaleCard, { attributes: true, attributeFilter: ['class'] });
    }

    if (sprFeedback) {
      const sprObserver = new MutationObserver(() => {
        if (sprFeedback.classList.contains('hidden')) {
          if (!rationaleCard || rationaleCard.classList.contains('hidden')) {
            state.graded = false;
            hideSheet();
          }
        } else {
          checkGradedState();
        }
      });
      sprObserver.observe(sprFeedback, { attributes: true, attributeFilter: ['class'] });
    }

    if (soundBtn) {
      soundBtn.addEventListener('click', () => {
        state.soundEnabled = !state.soundEnabled;
        saveState();
        renderStrip();
        if (state.soundEnabled) playCorrectChime();
      });
    }

    if (btnExplain) {
      btnExplain.addEventListener('click', () => {
        if (rationaleCard) {
          rationaleCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    }

    if (btnContinue) {
      btnContinue.addEventListener('click', () => {
        hideSheet();
        if (state.roundCount >= ROUND_SIZE) {
          showRoundModal();
        } else {
          triggerNextQuestion();
        }
      });
    }

    if (btnNextRound) {
      btnNextRound.addEventListener('click', () => {
        if (roundModal) roundModal.classList.add('hidden');
        state.roundCount = 0;
        state.roundCorrect = 0;
        state.roundXp = 0;
        state.roundBestStreak = 0;
        renderStrip();
        triggerNextQuestion();
      });
    }

    renderStrip();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
