const phone = matchMedia("(max-width: 719px)");
const touch = matchMedia("(pointer: coarse)");
const still = matchMedia("(prefers-reduced-motion: reduce)");

const players = new Map(
  [...document.querySelectorAll(".scene")].map((scene) => [scene.dataset.scene, player(scene)]),
);

// One recording: playback while half visible, loop after a hold, steps synced to the clock.
function player(scene) {
  const name = scene.dataset.scene;
  const video = scene.querySelector("video");
  const toggle = scene.querySelector(".toggle");
  const expand = scene.querySelector(".expand");
  const list = scene.querySelector(".steps");
  const title = scene.querySelector("h2").textContent;
  // iPhone has no element full screen, only the video's own player.
  const elementFullscreen = document.fullscreenEnabled && video.requestFullscreen;
  let full = false;
  let swapped = false; // full-screen file differs from the inline one
  let visible = false;
  let paused = false; // by the visitor
  let hold = 0;
  let frame = 0;
  let steps = [];
  let current = -1;
  let overlayAt = 0;

  const label = () => {
    const running = !video.paused || hold;
    toggle.dataset.state = running ? "pause" : "play";
    toggle.setAttribute("aria-label", `${running ? "Pause" : "Play"} recording: ${title}`);
  };
  const cancelHold = () => {
    clearTimeout(hold);
    hold = 0;
  };
  const stop = () => {
    cancelHold();
    video.pause();
    label();
  };
  const play = () => {
    cancelHold();
    video.play().catch(label);
  };
  const autoplay = () => {
    if (visible && !paused && !still.matches) play();
  };

  const paint = () => {
    const now = video.currentTime;
    let at = -1;
    steps.forEach((step, i) => {
      const end = steps[i + 1]?.t ?? step.end;
      step.fill.style.transform = `scaleX(${Math.min(1, Math.max(0, (now - step.t) / (end - step.t)))})`;
      if (now >= step.t && (now > 0 || !video.paused)) at = i;
    });
    if (at === current) return;
    steps[current]?.button.removeAttribute("aria-current");
    steps[at]?.button.setAttribute("aria-current", "step");
    current = at;
  };
  const tick = () => {
    paint();
    frame = video.paused ? 0 : requestAnimationFrame(tick);
  };

  const from = (time) => {
    paused = false;
    video.currentTime = time;
    play();
    paint();
  };
  // Changes file without losing the place. No argument: back to the <source> that fits.
  const reload = (src) => {
    const time = video.currentTime;
    if (src) video.src = src;
    else {
      video.removeAttribute("src");
      video.load();
    }
    video.currentTime = time;
  };
  const poster = () => {
    video.poster = `media/${name}${phone.matches ? "-m" : ""}.webp`;
  };

  // Full screen always plays the desktop cut, so a phone in landscape can read it.
  const enter = () => {
    full = true;
    swapped = !video.currentSrc.endsWith(`/${name}.mp4`);
    if (swapped) reload(`media/${name}.mp4`);
    video.controls = true;
    paused = false;
    play();
    if (elementFullscreen) video.requestFullscreen().catch(leave);
    else if (video.readyState) video.webkitEnterFullscreen();
    else video.addEventListener("loadedmetadata", () => video.webkitEnterFullscreen(), { once: true });
  };
  const leave = () => {
    if (!full) return;
    full = false;
    paused = video.paused;
    video.controls = false;
    if (swapped) {
      poster();
      video.preload = "metadata";
      reload();
    }
    if (paused) stop();
    else play();
  };

  video.controls = false;
  video.muted = true;
  toggle.hidden = false;
  label();
  expand.hidden = !(elementFullscreen || video.webkitEnterFullscreen);
  expand.setAttribute("aria-label", `Full screen recording: ${title}`);
  expand.addEventListener("click", enter);
  video.addEventListener("fullscreenchange", () => {
    if (document.fullscreenElement !== video) leave();
  });
  video.addEventListener("webkitendfullscreen", leave);

  video.addEventListener("play", () => {
    label();
    if (!frame) tick();
  });
  video.addEventListener("pause", label);
  video.addEventListener("seeked", paint);
  video.addEventListener("ended", () => {
    paint();
    if ((visible || full) && !paused && !still.matches) {
      hold = setTimeout(() => {
        hold = 0;
        play();
      }, 2500);
    }
    label();
  });
  // The last <source> failing means there is nothing to play.
  video.querySelector("source:last-of-type").addEventListener("error", () => {
    stop();
    toggle.hidden = true;
    expand.hidden = true;
  });

  toggle.addEventListener("click", () => {
    paused = !video.paused || Boolean(hold);
    if (paused) stop();
    else play();
  });

  new IntersectionObserver(
    (entries) => {
      const was = visible;
      visible = entries.at(-1).isIntersecting;
      if (full) return;
      if (visible) autoplay();
      else if (was) stop();
    },
    { threshold: 0.5 },
  ).observe(video);

  if (phone.matches) poster();
  phone.addEventListener("change", () => {
    // Rotating a phone in full screen must not reload the video.
    if (full) return;
    poster();
    cancelHold();
    reload();
    autoplay();
  });

  fetch(`media/${name}.json`)
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (!data) return;
      overlayAt = data.overlayAt ?? 0;
      steps = data.steps.map(({ t, label: text }) => {
        const button = document.createElement("button");
        const track = document.createElement("span");
        const fill = document.createElement("i");
        const item = document.createElement("li");
        button.type = "button";
        track.className = "track";
        track.append(fill);
        button.append(track, text);
        button.addEventListener("click", () => from(t));
        item.append(button);
        list.append(item);
        return { t, end: data.duration, button, fill };
      });
      list.hidden = false;
      paint();
    })
    .catch((error) => console.error(`media/${name}.json`, error));

  return {
    toggle,
    scene,
    watch() {
      toggle.focus({ preventScroll: true });
      from(overlayAt);
      video.scrollIntoView({ block: "center" });
    },
  };
}

// Missing stills leave their gray box instead of a broken-image mark.
for (const image of document.querySelectorAll(".still img")) {
  const blank = () => {
    image.removeAttribute("src");
    image.alt = "";
  };
  if (image.complete && !image.naturalWidth) blank();
  else image.addEventListener("error", blank, { once: true });
}

// ⌥Space opens a replica of Clip's compact bar.
const bar = document.querySelector(".bar");
const panel = bar.querySelector(".panel");
const input = bar.querySelector("input");
const listbox = bar.querySelector("[role=listbox]");
const enterHint = bar.querySelector(".bar-enter");
const options = [...listbox.children];
const tryKey = document.querySelector(".try");
let selected = null;
let opener = null;

function select(option) {
  selected?.setAttribute("aria-selected", "false");
  selected = option;
  if (option) {
    option.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  } else {
    input.removeAttribute("aria-activedescendant");
  }
}

function filter() {
  const query = input.value.trim().toLowerCase();
  const matches = options.filter((option) => option.textContent.toLowerCase().includes(query));
  listbox.replaceChildren(...matches);
  enterHint.hidden = !matches.length;
  select(matches[0] ?? null);
}

function open() {
  opener = document.activeElement;
  input.value = "";
  // On touch, focusing the field would raise the keyboard over the options.
  panel.autofocus = touch.matches;
  bar.showModal();
  filter();
  if (!touch.matches) input.focus();
}

function dismiss() {
  bar.close();
  opener?.focus({ preventScroll: true });
}

function choose(option) {
  bar.close();
  players.get(option.dataset.pick).watch();
}

const isShortcut = (event) => event.code === "Space" && event.altKey && !event.metaKey && !event.ctrlKey;

document.addEventListener("keydown", (event) => {
  if (isShortcut(event)) {
    event.preventDefault();
    if (event.repeat) return;
    if (bar.open) dismiss();
    else open();
    return;
  }
  if (!bar.open || event.isComposing) return;
  const { key } = event;
  if (key === "Escape") dismiss();
  else if (key === "Enter") {
    if (selected) choose(selected);
  } else if (key === "ArrowDown" || key === "ArrowUp") {
    const shown = listbox.children;
    if (shown.length) {
      const next = [...shown].indexOf(selected) + (key === "ArrowDown" ? 1 : -1);
      select(shown[(next + shown.length) % shown.length]);
    }
  } else return;
  event.preventDefault();
});
// Keeps the Space keyup from clicking whatever button gets focus back.
document.addEventListener("keyup", (event) => {
  if (isShortcut(event)) event.preventDefault();
});

input.addEventListener("input", filter);
listbox.addEventListener("pointermove", (event) => {
  const option = event.target.closest("li");
  if (option && option !== selected) select(option);
});
listbox.addEventListener("click", (event) => {
  const option = event.target.closest("li");
  if (option) choose(option);
});
// The dialog is filled by .panel, so a click on the dialog itself is outside it.
bar.addEventListener("click", (event) => {
  if (event.target === bar) dismiss();
});

tryKey.hidden = false;
tryKey.addEventListener("click", open);

for (const command of document.querySelectorAll(".command")) {
  const copy = command.querySelector(".copy");
  const text = command.querySelector("code").textContent;
  let copied = 0;
  copy.hidden = !navigator.clipboard;
  copy.addEventListener("click", async () => {
    await navigator.clipboard.writeText(text);
    copy.textContent = "Copied";
    clearTimeout(copied);
    copied = setTimeout(() => (copy.textContent = "Copy"), 2000);
  });
}
