import assert from "node:assert/strict";
import { By, error, until } from "selenium-webdriver";

export class DashboardPage {
  constructor(driver) {
    this.driver = driver;
  }

  async open(baseUrl) {
    await this.driver.get(`${baseUrl}/dashboard/`);
    await this.driver.wait(async () => (await this.text("#healthBadge")) === "backend: ok", 10_000);
  }

  async element(selector) {
    return this.driver.wait(until.elementLocated(By.css(selector)), 8_000);
  }

  async text(selector) {
    const element = await this.element(selector);
    return element.getText();
  }

  async click(selector) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const element = await this.element(selector);
      try {
        await this.driver.executeScript("arguments[0].scrollIntoView({block:'center'});", element);
        await element.click();
        return element;
      } catch (caught) {
        if (!(caught instanceof error.StaleElementReferenceError) || attempt === 2) throw caught;
      }
    }
    throw new Error(`Could not click dashboard element: ${selector}`);
  }

  async scriptClick(selector) {
    const element = await this.element(selector);
    await this.driver.executeScript("arguments[0].click();", element);
    return element;
  }

  async setValue(selector, value) {
    const element = await this.element(selector);
    await element.clear();
    await element.sendKeys(String(value));
  }

  async waitForText(selector, expected) {
    await this.driver.wait(async () => {
      try {
        return (await this.text(selector)).includes(expected);
      } catch (caught) {
        if (caught instanceof error.StaleElementReferenceError) return false;
        throw caught;
      }
    }, 8_000);
  }

  async openScreen(name) {
    await this.scriptClick(`nav button[data-tab="${name}"]`);
    const section = await this.element(`#tab-${name}`);
    await this.driver.wait(async () => (await section.getAttribute("class")).split(/\s+/).includes("active"), 8_000);
    assert.equal(await section.isDisplayed(), true, `screen ${name} should be displayed`);
  }
}
