import { CONFIG } from "../config";

export interface SearchCallbacks {
  onQuery(query: string, matches: string[]): void;
  onPick(topic: string): void;
}

export interface SearchElements {
  input: HTMLInputElement;
  listbox: HTMLUListElement;
  status: HTMLElement;
  /** Wrapper holding the list plus the keyboard-hint footer. */
  popover?: HTMLElement;
  footer?: HTMLElement;
}

interface Suggestion {
  topic: string;
  count: number;
}

/**
 * Search with an accessible combobox/listbox autocomplete. Matching is
 * case-insensitive; exact prefixes rank above substring matches, then by
 * repository count.
 */
export class SearchController {
  private elements: SearchElements;
  private callbacks: SearchCallbacks;
  private topics: { name: string; count: number }[];
  private suggestions: Suggestion[] = [];
  private activeIndex = -1;

  constructor(elements: SearchElements, topics: { name: string; count: number }[], callbacks: SearchCallbacks) {
    this.elements = elements;
    this.callbacks = callbacks;
    this.topics = [...topics].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    elements.input.addEventListener("input", () => this.update(elements.input.value));
    elements.input.addEventListener("keydown", (event) => this.handleKeyDown(event));
    elements.input.addEventListener("focus", () => {
      if (elements.input.value.trim().length > 0) {
        this.update(elements.input.value);
      }
    });
    elements.input.addEventListener("blur", () => {
      // Let a click on a suggestion land before closing the list.
      window.setTimeout(() => this.closeList(), 120);
    });
  }

  private update(rawQuery: string): void {
    const query = rawQuery.trim().toLowerCase();
    if (query.length === 0) {
      this.suggestions = [];
      this.closeList();
      this.callbacks.onQuery("", []);
      this.announce("");
      return;
    }

    const startsWith: Suggestion[] = [];
    const contains: Suggestion[] = [];
    for (const topic of this.topics) {
      const lower = topic.name.toLowerCase();
      if (lower === query) {
        startsWith.unshift({ topic: topic.name, count: topic.count });
      } else if (lower.startsWith(query)) {
        startsWith.push({ topic: topic.name, count: topic.count });
      } else if (lower.includes(query)) {
        contains.push({ topic: topic.name, count: topic.count });
      }
      if (startsWith.length >= CONFIG.searchLimit && contains.length >= CONFIG.searchLimit) {
        break;
      }
    }

    this.suggestions = [...startsWith, ...contains].slice(0, CONFIG.searchLimit);
    this.activeIndex = -1;
    this.renderList(query);
    this.callbacks.onQuery(rawQuery, this.suggestions.map((suggestion) => suggestion.topic));
    this.announce(
      this.suggestions.length === 0
        ? `No topics match ${rawQuery}`
        : `${this.suggestions.length} topic suggestions available`,
    );
  }

  private renderList(query: string): void {
    const { listbox } = this.elements;
    listbox.replaceChildren();
    if (this.suggestions.length === 0) {
      this.setOpen(false);
      return;
    }
    for (const [index, suggestion] of this.suggestions.entries()) {
      const item = document.createElement("li");
      item.className = "search__item";
      item.id = `search-option-${index}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", "false");

      const name = document.createElement("span");
      name.className = "search__item-name";
      name.textContent = suggestion.topic;

      const count = document.createElement("span");
      count.className = "search__item-count";
      count.textContent = `${suggestion.count.toLocaleString()} repos`;

      item.append(name, count);
      item.addEventListener("mousedown", (event) => {
        event.preventDefault();
        this.pick(index);
      });
      listbox.append(item);
    }
    void query;
    this.setOpen(true);
  }

  private setOpen(open: boolean): void {
    const { listbox, input, popover, footer } = this.elements;
    listbox.hidden = !open || this.suggestions.length === 0;
    if (popover) {
      popover.hidden = !open || this.suggestions.length === 0;
    }
    if (footer) {
      footer.hidden = !open || this.suggestions.length === 0;
    }
    input.setAttribute("aria-expanded", open && this.suggestions.length > 0 ? "true" : "false");
  }

  private announce(message: string): void {
    this.elements.status.textContent = message;
  }

  private closeList(): void {
    this.setOpen(false);
    this.elements.input.removeAttribute("aria-activedescendant");
    this.activeIndex = -1;
  }

  private moveActive(delta: number): void {
    if (this.suggestions.length === 0) {
      return;
    }
    const count = this.suggestions.length;
    this.activeIndex = (this.activeIndex + delta + count) % count;
    const options = this.elements.listbox.querySelectorAll<HTMLElement>('[role="option"]');
    options.forEach((option, index) => {
      const selected = index === this.activeIndex;
      option.setAttribute("aria-selected", selected ? "true" : "false");
      option.classList.toggle("is-active", selected);
    });
    const active = options[this.activeIndex];
    if (active) {
      this.elements.input.setAttribute("aria-activedescendant", active.id);
      active.scrollIntoView({ block: "nearest" });
    }
  }

  private pick(index: number): void {
    const suggestion = this.suggestions[index];
    if (!suggestion) {
      return;
    }
    this.elements.input.value = suggestion.topic;
    this.closeList();
    this.callbacks.onPick(suggestion.topic);
  }

  private handleKeyDown(event: KeyboardEvent): void {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        this.moveActive(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        this.moveActive(-1);
        break;
      case "Enter": {
        event.preventDefault();
        if (this.activeIndex >= 0) {
          this.pick(this.activeIndex);
        } else if (this.suggestions.length > 0) {
          this.pick(0);
        }
        break;
      }
      case "Escape": {
        event.preventDefault();
        this.elements.input.value = "";
        this.update("");
        this.elements.input.blur();
        break;
      }
      default:
        break;
    }
  }

  clear(): void {
    this.elements.input.value = "";
    this.update("");
  }

  focus(): void {
    this.elements.input.focus();
    this.elements.input.select();
  }

  setTopics(topics: { name: string; count: number }[]): void {
    this.topics = [...topics].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }
}
