'use strict';

const Homey = require('homey');
const ApiHelper = require('../../lib/api-helper');

const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

module.exports = class MyDevice extends Homey.Device {

  /**
   * onInit is called when the device is initialized.
   */
  async onInit() {
    this.log('MinRenovasjon has been inited');

    this.wasteTokens = {};

    // Try to unregister existing wasteType token first
    const wasteTypeTokenId = `wasteType_${this.getData().id}`;
    try {
      const existingWasteTypeToken = this.homey.flow.getToken(wasteTypeTokenId);
      if (existingWasteTypeToken) {
        await existingWasteTypeToken.unregister();
      }
    } catch (error) {}

    // Create device-specific wasteType token
    this.wasteTypeToken = await this.homey.flow.createToken(wasteTypeTokenId, {
      type: "string",
      title: `${this.homey.__('device.waste_type_tomorrow')} - ${this.getName()}`
    });

    const wasteTypes = [
      { key: 'paper', name: 'Papir' },
      { key: 'plastic', name: 'Plast' },
      { key: 'general', name: 'Restavfall' },
      { key: 'bio', name: 'Bioavfall' },
      { key: 'glass', name: 'Glass' },
      { key: 'garden', name: 'Hageavfall' },
      { key: 'clothes', name: 'Tekstil' },
      { key: 'electrical', name: 'Elektrisk' },
      { key: 'special', name: 'Spesialavfall' }
    ];

    for (const wasteType of wasteTypes) {
      const tokenId = `waste${wasteType.key.charAt(0).toUpperCase() + wasteType.key.slice(1)}Tomorrow_${this.getData().id}`;
      
      try {
        const existingToken = this.homey.flow.getToken(tokenId);
        if (existingToken) {
          await existingToken.unregister();
        }
      } catch (error) {}
      
      this.wasteTokens[wasteType.key] = await this.homey.flow.createToken(tokenId, {
        type: "boolean",
        title: `${wasteType.name} i morgen - ${this.getName()}`
      });
    }

    // Initial fetch and token update
    await this.refresh();

    // Check every hour: fetch new data once per day (retrying every hour until it
    // succeeds) and recalculate "days until pickup" from the cached calendar.
    this.refreshInterval = this.homey.setInterval(() => {
      this.refresh().catch(error => this.error('Hourly refresh failed:', error));
    }, REFRESH_INTERVAL_MS);
  }

  /**
   * onUninit is called when the app is stopped or the device is being re-initialised.
   */
  async onUninit() {
    this.stopRefreshInterval();
  }

  stopRefreshInterval() {
    if (this.refreshInterval) {
      this.homey.clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
  }

  /**
   * Returns today's date as YYYY-MM-DD in the Homey's own time zone.
   */
  getTodayKey() {
    let timeZone = 'Europe/Oslo';
    try {
      timeZone = this.homey.clock.getTimezone() || timeZone;
    } catch (error) {}
    return new Intl.DateTimeFormat('sv-SE', { timeZone }).format(new Date());
  }

  /**
   * Fetches new data from MinRenovasjon if it has not been fetched successfully today,
   * then always recalculates capabilities and tokens from the cached calendar so that
   * values such as "days until pickup" stay correct even if the API is unavailable.
   * Settings are read on every run so address changes are picked up.
   */
  async refresh() {
    if (this.refreshing) {
      return;
    }
    this.refreshing = true;

    try {
      const today = this.getTodayKey();

      if (this.lastSuccessfulFetch !== today) {
        const settings = this.getSettings();
        await this.updateFractions(settings.countyId, settings.streetName, settings.addressCode, settings.houseNumber);
        const fetched = await this.processMinRenovasjonResponse(settings.countyId, settings.streetName, settings.addressCode, settings.houseNumber);

        if (fetched) {
          this.lastSuccessfulFetch = today;
          this.log(`Waste calendar updated for ${today}`);
        } else {
          this.log('Could not fetch waste calendar, will retry in an hour');
        }
      }

      // Recalculate from cached data (also covers the case where the fetch failed)
      await this.applyCalendarData();
      await this.updateWasteTypeToken();
      await this.updateIndividualWasteTokens();
    } finally {
      this.refreshing = false;
    }
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   */
  async onAdded() {
    this.log('MinRenovasjon has been added');
  }

  /**
   * onSettings is called when the user updates the device's settings.
   * @param {object} event the onSettings event data
   * @param {object} event.oldSettings The old settings object
   * @param {object} event.newSettings The new settings object
   * @param {string[]} event.changedKeys An array of keys changed since the previous version
   * @returns {Promise<string|void>} return a custom message that will be displayed
   */
  async onSettings({ oldSettings, newSettings, changedKeys }) {
    
    const wasteSettingsChanged = changedKeys.some(key => key.startsWith('waste_'));
    
    if (wasteSettingsChanged) {
  
      for (const key of changedKeys) {
        if (key.startsWith('waste_')) {
          if (newSettings[key] === false) {
            // Remove capability if disabled
            if (this.hasCapability(key)) {
              await this.removeCapability(key);
            }
          } else if (newSettings[key] === true) {
            // Add capability back if enabled and we have data for it
            if (this.wasteData && this.fractions) {
              // Find if we have data for this capability
              const fraction = this.fractions.find(f => {
                const capabilityName = this.getCapabilityNameForFraction(f.Navn);
                return capabilityName === key;
              });
              
              if (fraction && this.wasteData[fraction.Id]) {
                if (!this.hasCapability(key)) {
                  await this.addCapability(key);
                }
                
                // Set the capability value
                const date = this.wasteData[fraction.Id];
                const dateString = date.toLocaleDateString('no-NO', { 
                  weekday: 'short', 
                  day: 'numeric', 
                  month: 'short' 
                });
                await this.setCapabilityValue(key, dateString);
              }
            }
          }
        }
      }
      
      // Recalculate next_pickup_days based on enabled waste types
      if (this.wasteData && this.fractions) {
        await this.updateNextPickupDays(newSettings);
        await this.updateNextPickupDate(newSettings);
        await this.updateNextPickupType(newSettings);
        await this.updateIndividualWasteTokens();
      }
    }
  }

  /**
   * onRenamed is called when the user updates the device's name.
   * This method can be used this to synchronise the name to the device.
   * @param {string} name The new name
   */
  async onRenamed(name) {
    this.log('MinRenovasjon was renamed');
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  async onDeleted() {
    this.log('MinRenovasjon has been deleted');
    
    // Stop the refresh interval when the device is deleted
    this.stopRefreshInterval();
    
    // Cleanup device-specific tokens
    if (this.wasteTypeToken) {
      try {
        await this.wasteTypeToken.unregister();
      } catch (error) {
      }
    }

    // Cleanup individual waste tokens
    if (this.wasteTokens) {
      for (const [wasteType, token] of Object.entries(this.wasteTokens)) {
        try {
          await token.unregister();
        } catch (error) {
        }
      }
    }
  }

  async processMinRenovasjonResponse(countyID, streetName, streetCode, houseNumber) {

    try {
      // Testdata: Use test calendar data instead of API call
      // const data = [
      //   {"FraksjonId":1,"Tommedatoer":["2025-07-29T00:00:00","2025-08-13T00:00:00"]},
      //   {"FraksjonId":3,"Tommedatoer":["2025-07-29T00:00:00","2025-08-13T00:00:00"]},
      //   {"FraksjonId":2,"Tommedatoer":["2025-07-29T00:00:00","2025-08-27T00:00:00"]},
      //   {"FraksjonId":4,"Tommedatoer":["2025-07-29T00:00:00","2025-09-24T00:00:00"]},
      //   {"FraksjonId":7,"Tommedatoer":["2025-07-29T00:00:00","2025-08-27T00:00:00"]}
      // ];
      
      const addressData = {
        countyId: countyID,
        streetName: streetName,
        addressCode: streetCode,
        houseNumber: houseNumber
      };
      
      const data = await ApiHelper.getCalendar(addressData, this.homey);
      
      if (!data || data.length === 0) {
        this.log('No calendar data found');
        return false;
      }

      // Cache the raw calendar so it can be re-evaluated every hour without a new API call
      this.calendarData = data;
      return true;
    } catch (error) {
      if (error.response) {
          // Feil i API-responsen
          this.error(this.homey.__('device.error.no_calendar'));
        } else {
          // Annen feil
          this.error(this.homey.__('device.error.general'), error.message);
        }
      return false;
    }
  }

  /**
   * Updates wasteData, capabilities and next pickup values from the cached calendar.
   * Past dates are skipped, so this gives correct values every day without a new fetch.
   */
  async applyCalendarData() {
    const data = this.calendarData;
    if (!data || data.length === 0 || !this.fractions) {
      return;
    }

    try {
      const wasteData = {};
      const today = new Date();
      today.setHours(0, 0, 0, 0); // Reset time to start of day

      data.forEach(item => {
        const fraction = item.FraksjonId;
        item.Tommedatoer.forEach(dateString => {
          const date = new Date(dateString);
          
          // Skip dates that are in the past
          if (date < today) {
            return;
          }
          
          if (!wasteData[fraction] || date < wasteData[fraction]) {
            wasteData[fraction] = date;
          }
        });
            });

      // Store wasteData for flow access
      this.wasteData = wasteData;

      // this.log(wasteData);
      
      const settings = await this.getSettings();
      // this.log(settings);

      // Remove capabilities that are no longer in the calendar data
      await this.removeObsoleteCapabilities(wasteData, settings);

      // Iterate over the wasteData object keys (fraction IDs)
      for (const fractionId of Object.keys(wasteData)) {
        const nextDate = wasteData[fractionId];
        const norwegianDate = nextDate.toLocaleDateString('no-NO', {
          weekday: 'short',
          month: 'short',
          day: 'numeric'
        });
        
        // Find the fraction object by ID
        const fraction = this.fractions.find(f => f.Id == fractionId);
        if (!fraction) {
          continue; // Skip if fraction not found
        }
        
        // Get the capability name based on fraction name keywords
        const capabilityName = this.getCapabilityNameForFraction(fraction.Navn);
        if (!capabilityName) {
          continue; // Skip if no matching capability
        }
        
        // Check if user wants to show this capability
        if (settings[capabilityName] === false) {
          // Remove capability if it exists but user has disabled it
          if (this.hasCapability(capabilityName)) {
            await this.removeCapability(capabilityName);
          }
          continue; // Skip adding/updating this capability if user has disabled it
        }
        
        // Add capability if it doesn't exist and set value
        if (!this.hasCapability(capabilityName)) {
          await this.addCapability(capabilityName);
        }
        await this.setCapabilityValue(capabilityName, norwegianDate);
      }
        
        await this.updateNextPickupDays(settings);
        await this.updateNextPickupDate(settings);
        await this.updateNextPickupType(settings);

    } catch (error) {
      this.error('Failed to apply waste calendar:', error);
    }
  }

  async removeObsoleteCapabilities(wasteData, settings) {
    try {
      // Get all waste-related capabilities currently on the device
      const currentCapabilities = this.getCapabilities().filter(cap => cap.startsWith('waste_'));
      
      // Build set of valid capability names from current wasteData
      const validCapabilities = new Set();
      
      if (this.fractions) {
        for (const fractionId of Object.keys(wasteData)) {
          const fraction = this.fractions.find(f => f.Id == fractionId);
          if (fraction) {
            const capabilityName = this.getCapabilityNameForFraction(fraction.Navn);
            if (capabilityName) {
              validCapabilities.add(capabilityName);
            }
          }
        }
      }
      
      // Remove capabilities that are no longer valid
      for (const capability of currentCapabilities) {
        if (!validCapabilities.has(capability)) {
          this.log(`Removing obsolete capability: ${capability}`);
          await this.removeCapability(capability);
        }
      }
      
    } catch (error) {
      this.homey.error('Failed to remove obsolete capabilities:', error);
    }
  }

  async updateFractions(countyID, streetName, streetCode, houseNumber) {

     const addressData = {
      countyId: countyID,
      streetName: streetName,
      addressCode: streetCode,
      houseNumber: houseNumber
    };
    
    const fractions = await ApiHelper.getFractions(addressData, this.homey);
    if (!fractions) {
      this.log('No fractions found');
      return;
    }
    // this.log(fractions);
    this.fractions = fractions;
  }

  getCapabilityNameForFraction(fractionName) {
    // Define keywords to search for in fraction names and their corresponding capabilities
    const keywordToCapability = [
      { keywords: ['rest'], capability: 'waste_general' },
      { keywords: ['papir', 'papp'], capability: 'waste_paper' },
      { keywords: ['glass'], capability: 'waste_glass' },
      { keywords: ['plast', 'plastic'], capability: 'waste_plastic' },
      { keywords: ['spesial', 'special'], capability: 'waste_special' },
      { keywords: ['tekstil', 'klær'], capability: 'waste_clothes' },
      { keywords: ['hage', 'garden'], capability: 'waste_garden' },
      { keywords: ['hvitevarer', 'EE', 'farlig'], capability: 'waste_electrical' },
      { keywords: ['mat', 'bio', 'organic'], capability: 'waste_bio' }
    ];

    const fractionNameLower = fractionName.toLowerCase();
    
    // Special handling: if fraction contains both 'mat' and 'rest', prioritize 'rest' (waste_general)
    // This handles cases like "Mat-/restavfall" where we want 'waste_general', not 'waste_bio'
    if (fractionNameLower.includes('rest') && fractionNameLower.includes('mat')) {
      return 'waste_general';
    }
    
    // Find matching capability based on keywords
    for (const mapping of keywordToCapability) {
      if (mapping.keywords.some(keyword => fractionNameLower.includes(keyword.toLowerCase()))) {
        return mapping.capability;
      }
    }
    
    return null; // No matching capability found
  }

  getStandardizedFractionName(fractionName) {
    // Get current language from Homey system
    const language = this.homey.i18n.getLanguage();
    
    // Define keywords to search for in fraction names and their standardized titles
    const keywordToTitle = [
      { keywords: ['rest'], titleNo: 'Restavfall', titleEn: 'General waste' },
      { keywords: ['papir', 'papp'], titleNo: 'Papir', titleEn: 'Paper' },
      { keywords: ['glass'], titleNo: 'Glass', titleEn: 'Glass' },
      { keywords: ['plast', 'plastic'], titleNo: 'Plast', titleEn: 'Plastic' },
      { keywords: ['spesial', 'special'], titleNo: 'Spesialavfall', titleEn: 'Special waste' },
      { keywords: ['tekstil', 'klær'], titleNo: 'Tekstil', titleEn: 'Textiles' },
      { keywords: ['hage', 'garden'], titleNo: 'Hageavfall', titleEn: 'Garden waste' },
      { keywords: ['hvitevarer', 'EE', 'farlig'], titleNo: 'Elektrisk', titleEn: 'Electrical' },
      { keywords: ['mat', 'bio', 'organic'], titleNo: 'Matavfall', titleEn: 'Bio waste' }
    ];

    const fractionNameLower = fractionName.toLowerCase();
    
    // Find matching title based on keywords
    for (const mapping of keywordToTitle) {
      if (mapping.keywords.some(keyword => fractionNameLower.includes(keyword.toLowerCase()))) {
        return language === 'en' ? mapping.titleEn : mapping.titleNo;
      }
    }
    
    return fractionName; // Return original name if no match found
  }

  formatFractionNamesList(fractionNames) {
    // Format list of fraction names with proper grammar using locales
    if (fractionNames.length === 1) {
      return fractionNames[0];
    } else if (fractionNames.length === 2) {
      const connector = this.homey.__('device.grammar.and');
      return `${fractionNames[0]}${connector}${fractionNames[1]}`;
    } else {
      // More than 2: use commas and connector before the last one
      const connector = this.homey.__('device.grammar.and');
      const lastItem = fractionNames.pop();
      return `${fractionNames.join(', ')}${connector}${lastItem}`;
    }
  }

  getFractionsOnEarliestDate(settings = null) {
    if (!this.wasteData || !this.fractions) {
      return { earliestDate: null, fractions: [] };
    }

    // Find earliest date (no need to filter past dates - already done in processMinRenovasjonResponse)
    let earliestDate = null;
    for (const fractionId of Object.keys(this.wasteData)) {
      const date = this.wasteData[fractionId];
      
      // Check if this fraction has a corresponding enabled capability (if settings provided)
      if (settings) {
        const fraction = this.fractions.find(f => f.Id == fractionId);
        if (fraction) {
          const capabilityName = this.getCapabilityNameForFraction(fraction.Navn);
          if (capabilityName && settings[capabilityName] === false) {
            continue; // Skip this fraction if its capability is disabled
          }
        }
      }
      
      if (!earliestDate || date < earliestDate) {
        earliestDate = date;
      }
    }

    if (!earliestDate) {
      return { earliestDate: null, fractions: [] };
    }

    // Find all fractions that have pickup on the earliest date
    const fractionsOnEarliestDate = [];
    for (const fractionId of Object.keys(this.wasteData)) {
      const date = this.wasteData[fractionId];
      
      // Check if this date matches the earliest date
      if (date.getTime() === earliestDate.getTime()) {
        // Check if this fraction has a corresponding enabled capability (if settings provided)
        const fraction = this.fractions.find(f => f.Id == fractionId);
        if (fraction) {
          const capabilityName = this.getCapabilityNameForFraction(fraction.Navn);
          
          if (settings && capabilityName && settings[capabilityName] === false) {
            continue; // Skip this fraction if its capability is disabled
          }
          
          if (!settings || (capabilityName && settings[capabilityName] !== false)) {
            const standardizedName = this.getStandardizedFractionName(fraction.Navn);
            fractionsOnEarliestDate.push({
              id: parseInt(fractionId),
              name: standardizedName,
              originalName: fraction.Navn,
              capabilityName: capabilityName
            });
          }
        }
      }
    }

    return { earliestDate, fractions: fractionsOnEarliestDate };
  }

  getWastePickupDate(wasteType) {
    if (!this.wasteData || !this.fractions) {
      return null;
    }

    // Define keywords to search for in fraction names
    const wasteTypeKeywords = {
      'general': ['rest'],
      'paper': ['papir', 'papp'],
      'glass': ['glass'],
      'plastic': ['plast', 'plastic'],
      'special': ['spesial', 'special'],
      'clothes': ['tekstil', 'klær'],
      'garden': ['hage', 'garden'],
      'electrical': ['hvitevarer', 'EE', 'farlig'],
      'bio': ['mat', 'bio', 'organic']
    };

    const keywords = wasteTypeKeywords[wasteType];
    if (!keywords) {
      return null;
    }

    // Find fraction by searching for keywords in the name (case insensitive)
    // IMPORTANT: For 'general' wasteType, we need to prioritize fractions that contain both 'mat' and 'rest'
    // over pure 'rest' fractions, because "Mat-/restavfall" should match 'general', not pure "Restavfall"
    let fraction = null;
    
    if (wasteType === 'general') {
      // First, try to find a fraction that contains both 'mat' and 'rest' (like "Mat-/restavfall")
      // This prioritizes combined fractions over pure "Restavfall" to handle cases where
      // the API returns "Mat-/restavfall" as a single fraction
      fraction = this.fractions.find(f => {
        const fractionName = f.Navn.toLowerCase();
        return fractionName.includes('rest') && fractionName.includes('mat');
      });
      
      // If no mat+rest fraction found, fall back to any fraction with 'rest'
      if (!fraction) {
        fraction = this.fractions.find(f => {
          const fractionName = f.Navn.toLowerCase();
          return fractionName.includes('rest') && !fractionName.includes('mat');
        });
      }
    } else {
      // For other waste types, use the original logic
      fraction = this.fractions.find(f => {
        const fractionName = f.Navn.toLowerCase();
        
        // Special handling: if searching for 'bio' (mat) but fraction contains both 'mat' and 'rest',
        // skip this match to avoid matching "Mat-/restavfall" when looking for pure bio waste
        if (wasteType === 'bio' && fractionName.includes('rest') && fractionName.includes('mat')) {
          return false;
        }
        
        return keywords.some(keyword => fractionName.includes(keyword.toLowerCase()));
      });
    }

    if (!fraction) {
      return null;
    }

    // Try both string and number keys to handle type mismatches
    const fractionIdNum = Number(fraction.Id);
    const fractionIdStr = String(fraction.Id);
    const pickupDate = this.wasteData[fraction.Id] || this.wasteData[fractionIdNum] || this.wasteData[fractionIdStr];

    // Return the Date object from wasteData
    return pickupDate || null;
  }

  getWastePickedUpTomorrow() {
    // Use the new function to get all pickups, but return in old format for compatibility
    const pickups = this.getAllWastePickedUpTomorrow();
    
    if (pickups.length > 0) {
      // Return the first pickup for backward compatibility
      return { 
        hasPickup: true, 
        wasteType: pickups[0].wasteType,
        fractionName: pickups[0].fractionName 
      };
    }

    return { hasPickup: false, wasteType: null };
  }

  async updateWasteTypeToken() {
    try {
      // Get all waste types being picked up tomorrow
      const tomorrowPickups = this.getAllWastePickedUpTomorrow();
      
      if (tomorrowPickups.length > 0) {
        // Get fraction names for all pickups
        const fractionNames = tomorrowPickups.map(pickup => pickup.fractionName);
        
        // Format the names with proper grammar using locales
        const tokenValue = this.formatFractionNamesList([...fractionNames]);
        
        await this.wasteTypeToken.setValue(tokenValue);
        // this.log(`Updated wasteType token to: ${tokenValue}`);
      } else {
        // No pickup tomorrow, set to empty value
        await this.wasteTypeToken.setValue('');
        // this.log('Updated wasteType token to empty (no pickup tomorrow)');
      }
    } catch (error) {
      this.homey.error('Failed to update wasteType token:', error);
    }
  }

  async updateIndividualWasteTokens() {
    try {
      if (!this.wasteTokens) {
        return; // Tokens not initialized yet
      }

      // Get all waste types being picked up tomorrow
      const tomorrowPickups = this.getAllWastePickedUpTomorrow();
      const tomorrowWasteTypes = new Set(tomorrowPickups.map(pickup => pickup.wasteType));

      // Update each individual waste token
      const wasteTypes = ['general', 'paper', 'glass', 'plastic', 'bio', 'garden', 'clothes', 'electrical', 'special'];
      
      for (const wasteType of wasteTypes) {
        if (this.wasteTokens[wasteType]) {
          const hasPickup = tomorrowWasteTypes.has(wasteType);
          await this.wasteTokens[wasteType].setValue(hasPickup);
          // this.log(`Updated ${wasteType} token to: ${hasPickup}`);
        }
      }
    } catch (error) {
      this.homey.error('Failed to update individual waste tokens:', error);
    }
  }

  getAllWastePickedUpTomorrow() {
    if (!this.wasteData || !this.fractions) {
      return [];
    }

    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0); // Reset time to start of day

    const settings = this.getSettings();
    const pickups = [];

    // Check all waste data for tomorrow's pickups
    for (const fractionId of Object.keys(this.wasteData)) {
      const pickupDate = this.wasteData[fractionId];
      const pickupDateNormalized = new Date(pickupDate);
      pickupDateNormalized.setHours(0, 0, 0, 0);

      if (pickupDateNormalized.getTime() === tomorrow.getTime()) {
        // Find the fraction info
        const fraction = this.fractions.find(f => f.Id == fractionId);
        if (fraction) {
          const capabilityName = this.getCapabilityNameForFraction(fraction.Navn);
          
          // Only include if this capability is enabled in settings
          if (capabilityName && settings[capabilityName] !== false) {
            // Map capability name to wasteType for the flow
            const wasteTypeMap = {
              'waste_general': 'general',
              'waste_paper': 'paper',
              'waste_plastic': 'plastic',
              'waste_bio': 'bio',
              'waste_glass': 'glass',
              'waste_garden': 'garden',
              'waste_special': 'special',
              'waste_electrical': 'electrical',
              'waste_clothes': 'clothes'
            };
            
            const wasteType = wasteTypeMap[capabilityName] || 'general';
            const standardizedName = this.getStandardizedFractionName(fraction.Navn);
            
            pickups.push({ 
              wasteType: wasteType,
              fractionName: standardizedName 
            });
          }
        }
      }
    }

    return pickups;
  }

  async updateNextPickupDays(settings, earliestDate = null) {
    // Use the helper function to get fractions on earliest date
    const result = this.getFractionsOnEarliestDate(settings);
    
    if (!result.earliestDate || result.fractions.length === 0) {
      // No enabled waste types have pickup dates, remove the capability
      if (this.hasCapability('next_pickup_days')) {
        await this.removeCapability('next_pickup_days');
        // this.log('Removed next_pickup_days - no enabled waste types');
      }
      return;
    }

    // Calculate days until pickup
    const today = new Date();
    today.setHours(0, 0, 0, 0); // Reset time to start of day
    const timeDiff = result.earliestDate.getTime() - today.getTime();
    const daysDiff = Math.ceil(timeDiff / (1000 * 3600 * 24));
    
    // Extract fraction names for display
    const fractionNames = result.fractions.map(f => f.name);
    
    // Format the fraction names with proper grammar using locales
    const formattedFractionNames = this.formatFractionNamesList([...fractionNames]);
    
    const daysText = daysDiff === 1 ? this.homey.__('device.pickup.day_to') : this.homey.__('device.pickup.days_to');
    const nextPickupText = `${daysDiff} ${daysText} ${formattedFractionNames}`;

    if (!this.hasCapability('next_pickup_days')) {
      await this.addCapability('next_pickup_days');
    }
    await this.setCapabilityValue('next_pickup_days', nextPickupText);
    
    // this.log(`Updated next pickup: ${nextPickupText}`);
  }

  async updateNextPickupDate(settings) {
    const result = this.getFractionsOnEarliestDate(settings);

    if (!result.earliestDate || result.fractions.length === 0) {
      if (this.hasCapability('next_pickup_date')) {
        await this.removeCapability('next_pickup_date');
      }
      return;
    }

    const dateObj = result.earliestDate instanceof Date ? result.earliestDate : new Date(result.earliestDate);
    if (isNaN(dateObj.getTime())) {
      this.log('updateNextPickupDate: invalid earliestDate', result.earliestDate);
      return;
    }

    const locale = this.homey.i18n.getLanguage() === 'en' ? 'en-GB' : 'no-NO';
    const dateString = dateObj.toLocaleDateString(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short'
    });

    if (!this.hasCapability('next_pickup_date')) {
      await this.addCapability('next_pickup_date');
    }
    await this.setCapabilityValue('next_pickup_date', dateString);
  }

  async updateNextPickupType(settings) {
    const result = this.getFractionsOnEarliestDate(settings);

    if (!result.earliestDate || result.fractions.length === 0) {
      if (this.hasCapability('next_pickup_type')) {
        await this.removeCapability('next_pickup_type');
      }
      return;
    }

    const fractionNames = result.fractions.map(f => f.name);
    const formattedFractionNames = this.formatFractionNamesList([...fractionNames]);

    if (!this.hasCapability('next_pickup_type')) {
      await this.addCapability('next_pickup_type');
    }
    await this.setCapabilityValue('next_pickup_type', formattedFractionNames);
  }

};
