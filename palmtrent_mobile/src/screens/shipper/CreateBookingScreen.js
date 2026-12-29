// screens/CreateBookingScreen.js
import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  TextInput,
  ScrollView,
  StyleSheet,
  StatusBar,
  Switch,
  Image,
  Alert,
  Platform,
  Modal,
  TouchableWithoutFeedback,
  ActivityIndicator
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import useAuth from '../../hook/useAuth';
import * as ImagePicker from 'expo-image-picker';
import locationService from '../../services/locationService';
import LocationPickerModal from '../../components/LocationPickerModal';
import vehicleService from '../../services/vehicleService';
import apiService from '../../services/apiService';

const CreateBookingScreen = ({ onNavigate, bookingData = {}, updateBookingData }) => {
  const { user } = useAuth();
  const navigation = useNavigation();
  const [step, setStep] = useState(1);
  const [showDateModal, setShowDateModal] = useState(false);
  const [tempDate, setTempDate] = useState('');
  const [tempTime, setTempTime] = useState('');
  const [images, setImages] = useState(bookingData.images || []);
  const [loading, setLoading] = useState(false);
  const [routeInfo, setRouteInfo] = useState(null);
  const [vehicleRecommendation, setVehicleRecommendation] = useState(null);
  const [locationSearchResults, setLocationSearchResults] = useState({
    pickup: [],
    delivery: []
  });
  // Precise coordinates for the typed addresses, captured from autocomplete
  // selection, "use current location", or a geocode at continue-time. Bookings
  // must carry real coordinates so tracking/distance work.
  const [locationCoords, setLocationCoords] = useState({
    pickup: bookingData.pickupCoordinates || null,
    delivery: bookingData.deliveryCoordinates || null
  });
  // Address lookup is slow enough to need its own feedback, and must not be
  // conflated with the screen-wide `loading` used by route/pricing calls.
  const [detectingLocation, setDetectingLocation] = useState(false);
  const [pickupAutoDetected, setPickupAutoDetected] = useState(false);
  const [searchState, setSearchState] = useState({ pickup: 'idle', delivery: 'idle' });
  // Which field the map picker is open for, and which fields were set by pin —
  // a pinned point has exact coordinates and never needs geocoding.
  const [pickerField, setPickerField] = useState(null);
  const [pinnedFields, setPinnedFields] = useState({ pickup: false, delivery: false });

  // Debounce timers and a per-field request counter so a slow response for an
  // earlier prefix can never overwrite results for what is now in the box.
  const searchTimersRef = useRef({});
  const searchSeqRef = useRef({ pickup: 0, delivery: 0 });
  const autoDetectRanRef = useRef(false);
  // Latest typed addresses, readable from async callbacks without stale closures.
  const latestLocationsRef = useRef({ pickupLocation: '', deliveryLocation: '' });

  // Reference data from API
  const [cargoTypes, setCargoTypes] = useState([]);
  const [insuranceOptions, setInsuranceOptions] = useState([]);
  const [dataLoading, setDataLoading] = useState(true);

  // Selection modals
  const [showCargoTypeModal, setShowCargoTypeModal] = useState(false);
  const [showInsuranceModal, setShowInsuranceModal] = useState(false);
  const [selectedCargoType, setSelectedCargoType] = useState(null);
  const [selectedInsurance, setSelectedInsurance] = useState(null);

  // ADDED: Pricing state
  const [calculatedPricing, setCalculatedPricing] = useState(null);

  // Booking templates (saved repeat routes). A template only prefills the
  // form; the price is still quoted by the server for this booking.
  const [templates, setTemplates] = useState([]);
  const [canSaveTemplates, setCanSaveTemplates] = useState(true);
  const [showTemplateModal, setShowTemplateModal] = useState(false);
  const [showSaveTemplateModal, setShowSaveTemplateModal] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [appliedTemplate, setAppliedTemplate] = useState(null);

  const [formData, setFormData] = useState({
    cargoType: bookingData.cargoType || '',
    cargoTypeId: bookingData.cargoTypeId || null,
    weight: bookingData.weight || '',
    weightUnit: bookingData.weightUnit || 'kg',
    pickupLocation: bookingData.pickupLocation || '',
    deliveryLocation: bookingData.deliveryLocation || '',
    pickupDate: bookingData.pickupDate || '',
    cargoValue: bookingData.cargoValue || '',
    specialInstructions: bookingData.specialInstructions || '',
    insurance: bookingData.insurance || false,
    insuranceOption: bookingData.insuranceOption || null,
    bookingType: bookingData.bookingType || 'single'
  });

  // Fetch reference data on mount
  useEffect(() => {
    fetchReferenceData();
  }, []);

  const fetchReferenceData = async () => {
    setDataLoading(true);
    try {
      const [cargoResponse, insuranceResponse] = await Promise.all([
        apiService.request('/reference/cargo-types/grouped'),
        apiService.request('/reference/insurance-options/by-category')
      ]);

      if (cargoResponse.success) {
        setCargoTypes(cargoResponse.data);
      }
      if (insuranceResponse.success) {
        setInsuranceOptions(insuranceResponse.data);
      }
    } catch (error) {
      console.error('Failed to fetch reference data:', error);
    } finally {
      setDataLoading(false);
    }
  };

  // Reload on focus so renames/deletes made on the manage screen show up.
  useEffect(() => {
    loadTemplates();
    return navigation.addListener('focus', loadTemplates);
  }, [navigation]);

  const loadTemplates = async () => {
    try {
      const response = await apiService.getBookingTemplates();
      if (response.success) {
        setTemplates(response.data || []);
        setCanSaveTemplates(response.meta?.canCreate !== false);
      }
    } catch (error) {
      // Templates are a convenience; the form works without them.
      console.log('Booking templates unavailable:', error.message);
    }
  };

  // Reference lists come grouped by category; flatten them to find one item.
  const findInGroups = (groups, predicate) => {
    for (const group of Object.values(groups || {})) {
      const items = Array.isArray(group) ? group : group?.items || group?.options || [];
      const match = items.find(predicate);
      if (match) return match;
    }
    return null;
  };

  // Re-select the template's cargo type and insurance option once the
  // reference data is available (it may still be loading when a template is
  // picked).
  useEffect(() => {
    if (!appliedTemplate) return;
    const cargo = appliedTemplate.cargo || {};
    if (cargo.type || cargo.typeId) {
      const match = findInGroups(cargoTypes, item =>
        (cargo.typeId && item._id === cargo.typeId) || item.name === cargo.type
      );
      if (match) setSelectedCargoType(match);
    }
    const insurance = appliedTemplate.insurance || {};
    if (insurance.required && insurance.optionId) {
      const option = findInGroups(insuranceOptions, item => item._id === insurance.optionId);
      if (option) {
        setSelectedInsurance(option);
        setFormData(prev => ({ ...prev, insuranceOption: option }));
      }
    }
  }, [appliedTemplate, cargoTypes, insuranceOptions]);

  const toCoords = (point) => (
    point?.coordinates?.latitude != null && point?.coordinates?.longitude != null
      ? { latitude: point.coordinates.latitude, longitude: point.coordinates.longitude }
      : null
  );

  // Templates saved on the web keep the city separately from the street.
  const fullAddress = (point) => {
    const address = point?.address || '';
    if (!point?.city || address.toLowerCase().includes(point.city.toLowerCase())) return address;
    return `${address}, ${point.city}`;
  };

  const applyTemplate = async (template) => {
    setShowTemplateModal(false);
    let current = template;
    try {
      const response = await apiService.useBookingTemplate(template._id);
      if (response.success && response.data) current = response.data;
    } catch (error) {
      console.log('Could not record template use:', error.message);
    }

    const cargo = current.cargo || {};
    // Set the values directly rather than via updateField so the saved
    // coordinates are kept and no address search is triggered. The pickup
    // date is left alone: templates never carry dates.
    setFormData(prev => ({
      ...prev,
      cargoType: cargo.type || '',
      cargoTypeId: cargo.typeId || null,
      weight: cargo.weight != null ? String(cargo.weight) : '',
      weightUnit: cargo.weightUnit || 'kg',
      cargoValue: cargo.value != null ? String(cargo.value) : '',
      specialInstructions: current.specialInstructions || '',
      pickupLocation: fullAddress(current.pickup),
      deliveryLocation: fullAddress(current.delivery),
      insurance: Boolean(current.insurance?.required),
      insuranceOption: null
    }));
    setSelectedCargoType(null);
    setSelectedInsurance(null);
    setLocationCoords({ pickup: toCoords(current.pickup), delivery: toCoords(current.delivery) });
    setPinnedFields({ pickup: false, delivery: false });
    setPickupAutoDetected(false);
    setLocationSearchResults({ pickup: [], delivery: [] });
    setSearchState({ pickup: 'idle', delivery: 'idle' });
    searchSeqRef.current.pickup += 1;
    searchSeqRef.current.delivery += 1;
    setCalculatedPricing(null);
    setAppliedTemplate(current);
    setTemplates(prev => prev.map(item => (item._id === current._id ? { ...item, ...current } : item)));

    if (typeof updateBookingData === 'function') {
      updateBookingData({
        templateId: current._id,
        preferredPaymentMethod: current.preferredPaymentMethod || ''
      });
    }
  };

  const openSaveTemplate = () => {
    // Suggest "Pickup → Delivery"; the shipper can rename it.
    setTemplateName(`${formData.pickupLocation.split(',')[0]} → ${formData.deliveryLocation.split(',')[0]}`.slice(0, 80));
    setShowSaveTemplateModal(true);
  };

  const saveTemplate = async () => {
    const name = templateName.trim();
    if (!name) {
      Alert.alert('Name required', 'Give the template a name you will recognise, e.g. "Weekly maize to Bulawayo".');
      return;
    }

    const toPoint = (address, coords) => ({
      address,
      ...(coords ? { coordinates: { latitude: coords.latitude, longitude: coords.longitude } } : {})
    });

    // Only the reusable parts of the booking are sent. No quote, no date.
    const payload = {
      name,
      pickup: toPoint(formData.pickupLocation, locationCoords.pickup),
      delivery: toPoint(formData.deliveryLocation, locationCoords.delivery),
      cargo: {
        type: formData.cargoType,
        typeId: formData.cargoTypeId || selectedCargoType?._id || '',
        weight: formData.weight === '' ? null : parseFloat(formData.weight),
        weightUnit: formData.weightUnit || 'kg',
        value: formData.cargoValue === '' ? null : parseFloat(formData.cargoValue)
      },
      specialInstructions: formData.specialInstructions,
      vehicle: { vehicleType: vehicleRecommendation?.vehicleType || '' },
      insurance: {
        required: Boolean(formData.insurance),
        optionId: selectedInsurance?._id || '',
        optionName: selectedInsurance?.name || ''
      },
      preferredPaymentMethod: bookingData.preferredPaymentMethod || ''
    };

    setSavingTemplate(true);
    try {
      const response = await apiService.createBookingTemplate(payload);
      if (!response.success) throw new Error(response.message || 'Could not save the template');
      setTemplates(prev => [response.data, ...prev]);
      setShowSaveTemplateModal(false);
      Alert.alert('Template saved', `"${name}" is ready for your next booking on this route.`);
    } catch (error) {
      Alert.alert('Could not save template', error.message || 'Please try again.');
    } finally {
      setSavingTemplate(false);
    }
  };

  const canSaveAsTemplate = Boolean(
    canSaveTemplates && formData.pickupLocation && formData.deliveryLocation && formData.cargoType
  );

  // Load vehicle recommendation when cargo details change
  useEffect(() => {
    if (formData.cargoType && formData.weight) {
      loadVehicleRecommendation();
    }
  }, [formData.cargoType, formData.weight]);

  // Calculate route when locations change. Debounced, because each run makes
  // the server geocode both addresses — firing that on every keystroke is both
  // slow and wasteful.
  useEffect(() => {
    if (!formData.pickupLocation || !formData.deliveryLocation) return;

    const timer = setTimeout(calculateRoute, 700);
    return () => clearTimeout(timer);
  }, [
    formData.pickupLocation,
    formData.deliveryLocation,
    locationCoords.pickup,
    locationCoords.delivery
  ]);

  // ADDED: Calculate pricing when all data is available
  useEffect(() => {
    if (routeInfo && vehicleRecommendation && formData.pickupDate) {
      calculatePricing();
    }
  }, [routeInfo, vehicleRecommendation, formData, images]);

  const loadVehicleRecommendation = async () => {
    try {
      const recommendation = await vehicleService.getVehicleRecommendation({
        cargoType: formData.cargoType,
        weight: formData.weight,
        cargoValue: formData.cargoValue
      });
      setVehicleRecommendation(recommendation);
    } catch (error) {
      console.error('Failed to load vehicle recommendation:', error);
    }
  };

  const calculateRoute = async () => {
    try {
      // Send the coordinates we already resolved so the server does not have to
      // geocode the addresses again.
      const route = await locationService.calculateRoute(
        formData.pickupLocation,
        formData.deliveryLocation,
        locationCoords.pickup,
        locationCoords.delivery
      );
      setRouteInfo(route);
    } catch (error) {
      console.error('Failed to calculate route:', error);
      setRouteInfo({
        distance: 440,
        duration: '7-8 hours',
        route: `${formData.pickupLocation} → ${formData.deliveryLocation}`
      });
    }
  };

  // ADDED: Calculate pricing function
  const calculatePricing = async () => {
    try {
      const pricingData = {
        route: {
          distance: routeInfo?.distance || 0,
          pickup: { address: formData.pickupLocation },
          delivery: { address: formData.deliveryLocation }
        },
        cargoDetails: {
          type: formData.cargoType,
          weight: parseFloat(formData.weight) || 0,
          value: parseFloat(formData.cargoValue) || 0,
          specialRequirements: formData.specialInstructions ? [formData.specialInstructions] : []
        },
        vehicleType: vehicleRecommendation?.vehicleType,
        insurance: { required: formData.insurance },
        isCrossBorder: isCrossBorderDestination(formData.deliveryLocation),
        paymentMethod: 'digital', // Default for calculation
        bookingType: formData.bookingType || 'single',
        urgency: 'standard' // Default urgency
      };

      const response = await apiService.post('/bookings/calculate-pricing', pricingData);
      
      if (response.success) {
        setCalculatedPricing(response.data);
      }
    } catch (error) {
      console.error('Failed to calculate pricing:', error);
      // No made-up estimate: the price always comes from the platform's rates
      setCalculatedPricing(null);
    }
  };

  /**
   * Fill a location field from the device's GPS position.
   *
   * `silent` is used for the automatic detection that runs when the screen
   * opens: it never interrupts with an alert and never overwrites an address
   * the shipper has already started typing.
   */
  const useCurrentLocationFor = async (field, { silent = false } = {}) => {
    const stateKey = field === 'pickupLocation' ? 'pickup' : 'delivery';
    setDetectingLocation(true);

    try {
      const location = await locationService.getCurrentLocationWithAddress();

      // The lookup takes a few seconds; if the shipper typed an address in the
      // meantime, theirs wins.
      if (silent && latestLocationsRef.current[field]) return;

      setFormData(prev => ({ ...prev, [field]: location.address }));
      setLocationCoords(prev => ({
        ...prev,
        [stateKey]: { latitude: location.latitude, longitude: location.longitude }
      }));
      setLocationSearchResults(prev => ({ ...prev, [stateKey]: [] }));
      if (stateKey === 'pickup') setPickupAutoDetected(true);

      if (!silent) {
        Alert.alert('Location Set', `Your current location has been set to: ${location.address}`);
      }
    } catch (error) {
      if (!silent) {
        Alert.alert('Location Error', error.message);
      } else {
        console.log('Automatic pickup detection skipped:', error.message);
      }
    } finally {
      setDetectingLocation(false);
    }
  };

  const handleUseCurrentLocation = (field) => useCurrentLocationFor(field);

  const openPicker = (field) => {
    clearTimeout(searchTimersRef.current[field === 'pickupLocation' ? 'pickup' : 'delivery']);
    setPickerField(field);
  };

  /**
   * Accept a pinned point. These coordinates are exact — the shipper put the
   * marker on the spot — so they take priority over anything a geocoder says.
   */
  const handlePickerConfirm = ({ latitude, longitude, address }) => {
    const field = pickerField;
    if (!field) return;
    const stateKey = field === 'pickupLocation' ? 'pickup' : 'delivery';

    setFormData(prev => ({ ...prev, [field]: address }));
    setLocationCoords(prev => ({ ...prev, [stateKey]: { latitude, longitude } }));
    setPinnedFields(prev => ({ ...prev, [stateKey]: true }));
    setLocationSearchResults(prev => ({ ...prev, [stateKey]: [] }));
    setSearchState(prev => ({ ...prev, [stateKey]: 'idle' }));
    searchSeqRef.current[stateKey] += 1; // discard any search still in flight
    if (stateKey === 'pickup') setPickupAutoDetected(false);
    setPickerField(null);
  };

  useEffect(() => {
    latestLocationsRef.current = {
      pickupLocation: formData.pickupLocation,
      deliveryLocation: formData.deliveryLocation
    };
  }, [formData.pickupLocation, formData.deliveryLocation]);

  // Pre-fill the pickup address from the device's position when the form opens
  // with no pickup yet. The shipper can edit or replace it like any other text.
  useEffect(() => {
    if (autoDetectRanRef.current) return;
    autoDetectRanRef.current = true;
    if (formData.pickupLocation) return;
    useCurrentLocationFor('pickupLocation', { silent: true });
  }, []);

  // Drop any pending debounced search when the screen goes away.
  useEffect(() => () => {
    Object.values(searchTimersRef.current).forEach(clearTimeout);
  }, []);

  const handleLocationSearch = (query, field) => {
    // Map form field to state key
    const stateKey = field === 'pickupLocation' ? 'pickup' : 'delivery';
    const trimmed = query.trim();

    clearTimeout(searchTimersRef.current[stateKey]);

    if (trimmed.length < 3) {
      searchSeqRef.current[stateKey] += 1; // invalidate anything in flight
      setLocationSearchResults(prev => ({ ...prev, [stateKey]: [] }));
      setSearchState(prev => ({ ...prev, [stateKey]: 'idle' }));
      return;
    }

    setSearchState(prev => ({ ...prev, [stateKey]: 'searching' }));

    searchTimersRef.current[stateKey] = setTimeout(async () => {
      const seq = ++searchSeqRef.current[stateKey];
      try {
        const results = await locationService.searchLocations(trimmed);
        if (seq !== searchSeqRef.current[stateKey]) return; // a newer query won
        setLocationSearchResults(prev => ({ ...prev, [stateKey]: results }));
        setSearchState(prev => ({
          ...prev,
          [stateKey]: results.length ? 'done' : 'empty'
        }));
      } catch (error) {
        console.error('Location search error:', error);
        if (seq !== searchSeqRef.current[stateKey]) return;
        setSearchState(prev => ({ ...prev, [stateKey]: 'error' }));
      }
    }, 400);
  };

  const updateField = (field, value) => {
    setFormData(prev => ({ ...prev, [field]: value }));

    if (field === 'pickupLocation' || field === 'deliveryLocation') {
      // Manual edits invalidate any previously captured coordinates.
      const stateKey = field === 'pickupLocation' ? 'pickup' : 'delivery';
      setLocationCoords(prev => (prev[stateKey] ? { ...prev, [stateKey]: null } : prev));
      // Retyping means the text no longer describes the pinned point.
      setPinnedFields(prev => (prev[stateKey] ? { ...prev, [stateKey]: false } : prev));
      if (stateKey === 'pickup') setPickupAutoDetected(false);
      handleLocationSearch(value, field);
    }
  };

  const showDateTimeModal = () => {
    if (formData.pickupDate) {
      const [datePart, timePart] = formData.pickupDate.split(' ');
      setTempDate(datePart || '');
      setTempTime(timePart || '');
    } else {
      const now = new Date();
      setTempDate(now.toISOString().split('T')[0]);
      setTempTime('12:00');
    }
    setShowDateModal(true);
  };

  const handleDateTimeConfirm = () => {
    if (tempDate && tempTime) {
      const formattedDate = `${tempDate} ${tempTime}`;
      updateField('pickupDate', formattedDate);
    }
    setShowDateModal(false);
  };

  const handleDateTimeCancel = () => {
    setShowDateModal(false);
  };

  const formatDisplayDate = (dateString) => {
    if (!dateString) return '';
    
    try {
      const [datePart, timePart] = dateString.split(' ');
      return `${datePart} at ${timePart}`;
    } catch (error) {
      return dateString;
    }
  };

  const requestPermissions = async () => {
    if (Platform.OS !== 'web') {
      const { status: cameraStatus } = await ImagePicker.requestCameraPermissionsAsync();
      const { status: libraryStatus } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      
      if (cameraStatus !== 'granted' || libraryStatus !== 'granted') {
        Alert.alert('Permission required', 'Sorry, we need camera and gallery permissions to make this work!');
        return false;
      }
    }
    return true;
  };

  const takePhoto = async () => {
    const hasPermission = await requestPermissions();
    if (!hasPermission) return;

    try {
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsEditing: true,
        aspect: [4, 3],
        quality: 0.8,
      });

      if (!result.canceled) {
        setImages(prev => [...prev, result.assets[0].uri]);
      }
    } catch (error) {
      Alert.alert('Error', 'Failed to take photo. Please try again.');
    }
  };

  const pickImage = async () => {
    const hasPermission = await requestPermissions();
    if (!hasPermission) return;

    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsMultipleSelection: true,
        allowsEditing: true,
        aspect: [4, 3],
        quality: 0.8,
      });

      if (!result.canceled) {
        const newImages = result.assets.map(asset => asset.uri);
        setImages(prev => [...prev, ...newImages]);
      }
    } catch (error) {
      Alert.alert('Error', 'Failed to select images. Please try again.');
    }
  };

  const removeImage = (index) => {
    setImages(prev => prev.filter((_, i) => i !== index));
  };

  const showImagePickerOptions = () => {
    Alert.alert(
      'Add Photos',
      'Choose an option',
      [
        {
          text: 'Take Photo',
          onPress: takePhoto,
        },
        {
          text: 'Choose from Gallery',
          onPress: pickImage,
        },
        {
          text: 'Cancel',
          style: 'cancel',
        },
      ]
    );
  };

  const isStep1Valid = formData.cargoType && formData.cargoValue;
  const isStep2Valid = formData.pickupLocation && formData.deliveryLocation && formData.pickupDate;

  // Pickup and delivery must be different locations.
  // Metres between two coordinates (haversine).
  const metresBetween = (a, b) => {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(b.latitude - a.latitude);
    const dLng = toRad(b.longitude - a.longitude);
    const h =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };

  // Pickup and delivery must be different places.
  //
  // Comparing the address text is not good enough once points can be pinned:
  // two stands a kilometre apart in Mabvuku both reverse-geocode to
  // "Mabvuku, Harare", and comparing strings would reject a perfectly valid
  // booking. Whenever both points have coordinates, trust those instead.
  const isSameLocation = (() => {
    if (!formData.pickupLocation || !formData.deliveryLocation) return false;

    if (locationCoords.pickup && locationCoords.delivery) {
      return metresBetween(locationCoords.pickup, locationCoords.delivery) < 50;
    }

    return (
      formData.pickupLocation.trim().toLowerCase() ===
      formData.deliveryLocation.trim().toLowerCase()
    );
  })();

  const crossBorderCountries = ['South Africa', 'Botswana', 'Zambia', 'Mozambique', 'Namibia'];

  const isCrossBorderDestination = (deliveryLocation) => {
    if (!deliveryLocation) return false;
    return crossBorderCountries.some(country => 
      deliveryLocation.toLowerCase().includes(country.toLowerCase())
    );
  };

  // Resolve precise coordinates for both addresses before submitting. Prefers
  // coordinates already captured from autocomplete/current-location; otherwise
  // geocodes the typed address. Returns null when an address cannot be resolved.
  const ensureLocationCoordinates = async () => {
    const resolved = { ...locationCoords };
    const targets = [
      ['pickup', formData.pickupLocation],
      ['delivery', formData.deliveryLocation]
    ];

    for (const [key, address] of targets) {
      if (resolved[key]) continue;
      try {
        const result = await locationService.geocode(address);
        if (result?.coordinates?.latitude != null && result?.coordinates?.longitude != null) {
          resolved[key] = {
            latitude: result.coordinates.latitude,
            longitude: result.coordinates.longitude
          };
          // Update the form field with the canonical full address returned by
          // Google so "Mashingwe" becomes "19 Mashingwe, New Mabvuku, Harare, Zimbabwe".
          const formField = key === 'pickup' ? 'pickupLocation' : 'deliveryLocation';
          if (result.address && result.address !== address) {
            setFormData(prev => ({ ...prev, [formField]: result.address }));
          }
        }
      } catch (error) {
        console.error(`Could not geocode ${key} address:`, error);
      }
    }

    setLocationCoords(resolved);
    return resolved;
  };

  // UPDATED: Handle continue with proper data mapping
  const handleContinue = async () => {
    let resolvedCoords = null;
    if (step === 2 && isStep2Valid) {
      setLoading(true);
      try {
        resolvedCoords = await ensureLocationCoordinates();
      } finally {
        setLoading(false);
      }
      if (!resolvedCoords.pickup || !resolvedCoords.delivery) {
        const isPickup = !resolvedCoords.pickup;
        const which = isPickup ? 'pickup' : 'delivery';
        const buttons = [
          { text: 'Edit address', style: 'cancel' },
          ...(isPickup
            ? [{
                text: 'Use my location',
                onPress: () => useCurrentLocationFor('pickupLocation')
              }]
            : [])
        ];

        Alert.alert(
          'Address not found',
          `We could not place the ${which} address on the map. Try adding the suburb and city ` +
            `(e.g. "19 Mashingwe Street, Mabvuku, Harare"), or pick one of the suggestions, so ` +
            `the transporter can navigate to it.`,
          buttons
        );
        return;
      }
    }

    if (step === 2 && isSameLocation) {
      Alert.alert(
        'Same Location',
        'Pickup and delivery locations cannot be the same. Please enter a different delivery address.'
      );
      return;
    }

    if (step === 2 && isCrossBorderDestination(formData.deliveryLocation)) {
      // Prepare data for cross-border booking
      const bookingDataForReview = {
        // Basic booking info
        bookingType: formData.bookingType,
        
        // Cargo details (mapped to backend structure)
        cargoType: formData.cargoType,
        weight: parseFloat(formData.weight),
        weightUnit: formData.weightUnit || 'kg',
        cargoValue: parseFloat(formData.cargoValue),
        specialInstructions: formData.specialInstructions,
        images: images,
        
        // Route details (mapped to backend structure)
        pickupLocation: formData.pickupLocation,
        deliveryLocation: formData.deliveryLocation,
        pickupCoordinates: resolvedCoords?.pickup || locationCoords.pickup,
        deliveryCoordinates: resolvedCoords?.delivery || locationCoords.delivery,
        pickupDate: formData.pickupDate,

        // Additional data
        insurance: formData.insurance,
        isCrossBorder: true,
        
        // Calculated data
        routeInfo: routeInfo,
        vehicleRecommendation: vehicleRecommendation,
        pricing: calculatedPricing
      };

      updateBookingData(bookingDataForReview);
      onNavigate('cross-border-booking');
    } else if (step === 2 && isStep2Valid) {
      // Prepare complete booking data for review
      const bookingDataForReview = {
        // Basic booking info
        bookingType: formData.bookingType || 'single',
        
        // Cargo details (mapped to backend structure)
        cargoType: formData.cargoType,
        weight: parseFloat(formData.weight),
        weightUnit: formData.weightUnit || 'kg',
        cargoValue: parseFloat(formData.cargoValue),
        specialInstructions: formData.specialInstructions,
        images: images,
        
        // Route details (mapped to backend structure)
        pickupLocation: formData.pickupLocation,
        deliveryLocation: formData.deliveryLocation,
        pickupCoordinates: resolvedCoords?.pickup || locationCoords.pickup,
        deliveryCoordinates: resolvedCoords?.delivery || locationCoords.delivery,
        pickupDate: formData.pickupDate,

        // Insurance and cross-border
        insurance: formData.insurance,
        isCrossBorder: isCrossBorderDestination(formData.deliveryLocation),
        
        // Calculated data
        routeInfo: routeInfo,
        vehicleRecommendation: vehicleRecommendation,
        pricing: calculatedPricing
      };

      console.log("Sending to review screen:", bookingDataForReview);
      updateBookingData(bookingDataForReview);
      onNavigate('booking-review');
    } else if (step < 2) {
      setStep(step + 1);
    }
  };

  // Zimbabwean suburb streets are largely unmapped, so a suggestion often pins
  // the suburb rather than the address. Say so instead of implying precision we
  // do not have — the driver needs to know they will have to call.
  const precisionNote = (item) => {
    if (item.precision === 'street') return 'Street found — house number is not mapped';
    if (item.precision === 'area' || item.approximate) {
      return 'Only the suburb could be mapped — the driver will call for directions';
    }
    return null;
  };

  /** Status line under a location field: pinned point, or GPS auto-detect. */
  const renderLocationBadge = (stateKey) => {
    if (pinnedFields[stateKey]) {
      return (
        <View style={styles.detectedHint}>
          <MaterialIcons name="place" size={14} color="#16a34a" />
          <Text style={styles.detectedHintText}>
            Exact point pinned on the map — the driver will navigate straight to it.
          </Text>
        </View>
      );
    }

    if (stateKey === 'pickup' && pickupAutoDetected) {
      return (
        <View style={styles.detectedHint}>
          <MaterialIcons name="my-location" size={14} color="#16a34a" />
          <Text style={styles.detectedHintText}>
            Detected from your current location — edit it or pin the exact spot on the map.
          </Text>
        </View>
      );
    }

    return null;
  };

  const renderLocationSearchResults = (stateKey) => {
    const results = locationSearchResults[stateKey];
    const status = searchState[stateKey];

    if (!results || results.length === 0) {
      // Tell the shipper what is happening instead of leaving a dead text box.
      if (status === 'searching') {
        return (
          <View style={styles.searchStatus}>
            <ActivityIndicator size="small" color="#0C2D48" />
            <Text style={styles.searchStatusText}>Searching addresses…</Text>
          </View>
        );
      }
      if (status === 'empty') {
        return (
          <View style={styles.searchStatus}>
            <MaterialIcons name="info-outline" size={16} color="#b45309" />
            <Text style={styles.searchStatusText}>
              No match yet. Try the street and suburb, e.g. "Mashingwe Street, Mabvuku, Harare".
            </Text>
          </View>
        );
      }
      if (status === 'error') {
        return (
          <View style={styles.searchStatus}>
            <MaterialIcons name="wifi-off" size={16} color="#b91c1c" />
            <Text style={styles.searchStatusText}>
              Could not reach the address service. Check your connection and try again.
            </Text>
          </View>
        );
      }
      return null;
    }

    // Map state key back to form field
    const formField = stateKey === 'pickup' ? 'pickupLocation' : 'deliveryLocation';

    return (
      <View style={styles.searchResults}>
        <ScrollView
          nestedScrollEnabled={true}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={true}
        >
          {results.slice(0, 5).map((item, index) => (
            <TouchableOpacity
              key={index}
              style={styles.searchResultItem}
              onPress={() => {
                // Set the value directly (not via updateField) so we don't
                // re-trigger the location search, which would immediately
                // repopulate and reopen this dropdown over the next field.
                setFormData(prev => ({ ...prev, [formField]: item.address }));

                // If the result already carries coordinates use them directly;
                // otherwise fetch them via the place-details endpoint (Google).
                const resolveCoords = async () => {
                  if (item.latitude != null && item.longitude != null) {
                    return { latitude: item.latitude, longitude: item.longitude };
                  }
                  if (item.placeId) {
                    try {
                      const details = await apiService.request(`/routes/place/${item.placeId}`);
                      if (details.success && details.data?.lat != null) {
                        return { latitude: details.data.lat, longitude: details.data.lng };
                      }
                    } catch (_) {}
                  }
                  return null;
                };

                resolveCoords().then(coords => {
                  setLocationCoords(prev => ({ ...prev, [stateKey]: coords }));
                });

                setLocationSearchResults(prev => ({ ...prev, [stateKey]: [] }));
                setSearchState(prev => ({ ...prev, [stateKey]: 'idle' }));
                if (stateKey === 'pickup') setPickupAutoDetected(false);
              }}
            >
              <MaterialIcons name="location-on" size={16} color="#6b7280" />
              <View style={styles.searchResultTextWrap}>
                <Text style={styles.searchResultText} numberOfLines={2}>{item.address}</Text>
                {precisionNote(item) && (
                  <Text style={styles.searchResultNote}>{precisionNote(item)}</Text>
                )}
              </View>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </View>
    );
  };

  return (
    <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      
      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Book Transport</Text>
        <View style={styles.progressContainer}>
          <View style={styles.progressBar}>
            <View style={[styles.progressStep, step >= 1 && styles.progressStepActive]} />
            <View style={[styles.progressStep, step >= 2 && styles.progressStepActive]} />
          </View>
          <Text style={styles.progressText}>Step {step} of 2</Text>
        </View>
      </View>

      <ScrollView style={styles.scrollView} showsVerticalScrollIndicator={false}>
        <View style={styles.content}>
          {step === 1 && (
            <View style={styles.stepContainer}>
              <Text style={styles.stepTitle}>Cargo Details</Text>

              {templates.length > 0 && (
                <TouchableOpacity
                  style={styles.templateBanner}
                  onPress={() => setShowTemplateModal(true)}
                  activeOpacity={0.7}
                >
                  <MaterialIcons name="bookmark" size={20} color="#0C2D48" />
                  <View style={styles.templateBannerTextWrap}>
                    <Text style={styles.templateBannerTitle}>
                      {appliedTemplate ? `Using "${appliedTemplate.name}"` : 'Use a saved route'}
                    </Text>
                    <Text style={styles.templateBannerSubtitle}>
                      {templates.length} template{templates.length === 1 ? '' : 's'} • prices are quoted fresh
                    </Text>
                  </View>
                  <MaterialIcons name="chevron-right" size={22} color="#6b7280" />
                </TouchableOpacity>
              )}

              <View style={styles.inputContainer}>
                <Text style={styles.label}>What are you transporting? *</Text>
                <TouchableOpacity
                  style={styles.selectInput}
                  onPress={() => setShowCargoTypeModal(true)}
                >
                  <Text style={selectedCargoType ? styles.selectInputText : styles.selectInputPlaceholder}>
                    {selectedCargoType?.name || 'Select cargo type...'}
                  </Text>
                  <MaterialIcons name="arrow-drop-down" size={24} color="#6b7280" />
                </TouchableOpacity>
                {selectedCargoType && (
                  <View style={styles.cargoTypeInfo}>
                    <Text style={styles.cargoTypeCategory}>
                      Category: {selectedCargoType.category}
                    </Text>
                    {selectedCargoType.specialRequirements?.length > 0 && (
                      <Text style={styles.cargoTypeRequirements}>
                        Requirements: {selectedCargoType.specialRequirements.join(', ')}
                      </Text>
                    )}
                  </View>
                )}
              </View>

              <View style={styles.inputContainer}>
                <Text style={styles.label}>Quantity / Weight <Text style={{ color: '#6b7280', fontWeight: 'normal' }}>(Optional)</Text></Text>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    placeholder="e.g., 5000"
                    value={formData.weight}
                    onChangeText={(value) => updateField('weight', value)}
                    keyboardType="numeric"
                  />
                  <View style={{ width: 110 }}>
                    {/* Unit picker — cycles through the allowed units */}
                    {['kg', 'tonnes', 'lbs', 'litres', 'units'].map((unit) => null) /* used for reference */}
                    <TouchableOpacity
                      style={[styles.selectInput, { justifyContent: 'center', alignItems: 'center', paddingHorizontal: 8 }]}
                      onPress={() => {
                        const units = ['kg', 'tonnes', 'lbs', 'litres', 'units'];
                        const current = formData.weightUnit || 'kg';
                        const next = units[(units.indexOf(current) + 1) % units.length];
                        updateField('weightUnit', next);
                      }}
                    >
                      <Text style={styles.selectInputText}>{formData.weightUnit || 'kg'} ▾</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              </View>

              <View style={styles.inputContainer}>
                <Text style={styles.label}>Cargo Value (USD) *</Text>
                <TextInput
                  style={styles.input}
                  placeholder="e.g., 10000"
                  value={formData.cargoValue}
                  onChangeText={(value) => updateField('cargoValue', value)}
                  keyboardType="numeric"
                />
                <Text style={styles.helperText}>Required for insurance calculation</Text>
              </View>

              {/* Insurance Selection */}
              <View style={styles.inputContainer}>
                <Text style={styles.label}>Insurance Coverage</Text>
                <TouchableOpacity
                  style={styles.selectInput}
                  onPress={() => setShowInsuranceModal(true)}
                >
                  <View style={styles.insuranceSelectContent}>
                    <MaterialIcons
                      name={formData.insurance ? "verified-user" : "security"}
                      size={20}
                      color={formData.insurance ? "#16a34a" : "#6b7280"}
                    />
                    <Text style={selectedInsurance ? styles.selectInputText : styles.selectInputPlaceholder}>
                      {selectedInsurance?.name || (formData.insurance ? 'Insurance Selected' : 'No Insurance (Tap to add)')}
                    </Text>
                  </View>
                  <MaterialIcons name="arrow-drop-down" size={24} color="#6b7280" />
                </TouchableOpacity>
                {selectedInsurance && (
                  <View style={styles.insuranceInfo}>
                    <View style={styles.insuranceInfoRow}>
                      <Text style={styles.insuranceInfoLabel}>Rate:</Text>
                      <Text style={styles.insuranceInfoValue}>
                        {((selectedInsurance.baseRate || selectedInsurance.rate || 0) * 100).toFixed(2)}%
                      </Text>
                    </View>
                    {formData.cargoValue && (
                      <View style={styles.insuranceInfoRow}>
                        <Text style={styles.insuranceInfoLabel}>Est. Premium:</Text>
                        <Text style={styles.insuranceInfoValue}>
                          ${(parseFloat(formData.cargoValue) * (selectedInsurance.baseRate || selectedInsurance.rate || 0)).toFixed(2)}
                        </Text>
                      </View>
                    )}
                    <View style={styles.insuranceInfoRow}>
                      <Text style={styles.insuranceInfoLabel}>Max Premium:</Text>
                      <Text style={styles.insuranceInfoValue}>
                        ${(selectedInsurance.calculation?.maxPremium || selectedInsurance.maxCoverage)?.toLocaleString() || 'N/A'}
                      </Text>
                    </View>
                  </View>
                )}
                <Text style={styles.helperText}>
                  Choose insurance based on cargo type: livestock, dangerous goods, agriculture, etc.
                </Text>
              </View>

              <View style={styles.inputContainer}>
                <Text style={styles.label}>Special Instructions (Optional)</Text>
                <TextInput
                  style={[styles.input, styles.textArea]}
                  placeholder="e.g., Keep dry, covered load, fragile"
                  value={formData.specialInstructions}
                  onChangeText={(value) => updateField('specialInstructions', value)}
                  multiline
                  numberOfLines={3}
                  textAlignVertical="top"
                />
              </View>

              <View style={styles.photoSection}>
                <Text style={styles.label}>Cargo Photos (Optional)</Text>
                <Text style={styles.helperText}>Help transporters see your cargo</Text>
                
                {images.length > 0 && (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.imagesContainer}>
                    {images.map((uri, index) => (
                      <View key={index} style={styles.imageWrapper}>
                        <Image source={{ uri }} style={styles.selectedImage} />
                        <TouchableOpacity 
                          style={styles.removeImageButton}
                          onPress={() => removeImage(index)}
                        >
                          <MaterialIcons name="close" size={16} color="white" />
                        </TouchableOpacity>
                      </View>
                    ))}
                  </ScrollView>
                )}

                <TouchableOpacity 
                  style={styles.photoUpload} 
                  activeOpacity={0.7}
                  onPress={showImagePickerOptions}
                >
                  <MaterialIcons name="camera-alt" size={48} color="#9ca3af" />
                  <Text style={styles.photoTitle}>Add Photos</Text>
                  <Text style={styles.photoSubtitle}>Take photo or choose from gallery</Text>
                  <Text style={styles.photoButton}>Choose Photos</Text>
                </TouchableOpacity>
              </View>

              {/* ADDED: Show estimated pricing in step 1 */}
              {calculatedPricing && (
                <View style={styles.pricePreview}>
                  <Text style={styles.pricePreviewTitle}>Estimated Price</Text>
                  <Text style={styles.pricePreviewAmount}>
                    USD ${calculatedPricing.totals?.total || 0}
                  </Text>
                  <Text style={styles.pricePreviewBreakdown}>
                    Base: ${calculatedPricing.breakdown?.baseTransportFee || 0} • 
                    Platform: ${calculatedPricing.breakdown?.platformFee || 0} • 
                    Insurance: ${calculatedPricing.breakdown?.insurance || 0}
                  </Text>
                </View>
              )}
            </View>
          )}

          {step === 2 && (
            <View style={styles.stepContainer}>
              <Text style={styles.stepTitle}>Route & Schedule</Text>

              <View style={[styles.inputContainer, { zIndex: 100 }]}>
                <Text style={styles.label}>Pickup Location *</Text>
                <View style={styles.inputWithIcon}>
                  <MaterialIcons name="location-on" size={20} color="#9ca3af" style={styles.inputIcon} />
                  <TextInput
                    style={[styles.input, styles.inputWithIconPadding]}
                    placeholder="e.g., 19 Mashingwe Street, Mabvuku, Harare"
                    value={formData.pickupLocation}
                    onChangeText={(value) => updateField('pickupLocation', value)}
                  />
                </View>
                {renderLocationSearchResults('pickup')}
                {renderLocationBadge('pickup')}
                <View style={styles.locationActions}>
                  <TouchableOpacity
                    onPress={() => handleUseCurrentLocation('pickupLocation')}
                    disabled={detectingLocation}
                  >
                    {detectingLocation ? (
                      <View style={styles.detectingRow}>
                        <ActivityIndicator size="small" color="#0C2D48" />
                        <Text style={styles.detectingText}>Finding your location…</Text>
                      </View>
                    ) : (
                      <Text style={styles.locationButton}>Use Current Location</Text>
                    )}
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => openPicker('pickupLocation')}>
                    <View style={styles.detectingRow}>
                      <MaterialIcons name="place" size={16} color="#0C2D48" />
                      <Text style={styles.locationButton}>Pin on map</Text>
                    </View>
                  </TouchableOpacity>
                </View>
              </View>

              <View style={[styles.inputContainer, { zIndex: 50 }]}>
                <Text style={styles.label}>Delivery Location *</Text>
                <View style={styles.inputWithIcon}>
                  <MaterialIcons name="location-on" size={20} color="#9ca3af" style={styles.inputIcon} />
                  <TextInput
                    style={[styles.input, styles.inputWithIconPadding]}
                    placeholder="e.g., 5 Kelvin Road, Graniteside, Harare"
                    value={formData.deliveryLocation}
                    onChangeText={(value) => updateField('deliveryLocation', value)}
                  />
                </View>
                {renderLocationSearchResults('delivery')}
                {renderLocationBadge('delivery')}
                <View style={styles.locationActions}>
                  <TouchableOpacity onPress={() => openPicker('deliveryLocation')}>
                    <View style={styles.detectingRow}>
                      <MaterialIcons name="place" size={16} color="#0C2D48" />
                      <Text style={styles.locationButton}>Pin on map</Text>
                    </View>
                  </TouchableOpacity>
                </View>
                {isSameLocation && (
                  <Text style={{ color: '#dc2626', fontSize: 12, marginTop: 4 }}>
                    ⚠ Delivery location must be different from pickup
                  </Text>
                )}
              </View>

              {routeInfo && (
                <View style={styles.routeInfo}>
                  <View style={styles.routeRow}>
                    <Text style={styles.routeLabel}>Distance</Text>
                    <Text style={styles.routeValue}>{routeInfo.distance} km</Text>
                  </View>
                  <View style={styles.routeRow}>
                    <Text style={styles.routeLabel}>Est. Duration</Text>
                    <Text style={styles.routeDuration}>{routeInfo.duration}</Text>
                  </View>
                </View>
              )}

              <View style={styles.inputContainer}>
                <Text style={styles.label}>Pickup Date & Time *</Text>
                
                <TouchableOpacity 
                  style={styles.dateInput}
                  onPress={showDateTimeModal}
                >
                  <View style={styles.inputWithIcon}>
                    <MaterialIcons name="calendar-today" size={20} color="#9ca3af" style={styles.inputIcon} />
                    <Text style={[styles.dateInputText, !formData.pickupDate && styles.placeholderText]}>
                      {formData.pickupDate ? formatDisplayDate(formData.pickupDate) : 'Select date and time'}
                    </Text>
                  </View>
                </TouchableOpacity>
              </View>

              {vehicleRecommendation && (
                <View style={styles.vehicleRecommendation}>
                  <Text style={styles.vehicleTitle}>✅ Recommended Vehicle</Text>
                  <Text style={styles.vehicleType}>{vehicleRecommendation.displayName}</Text>
                  <Text style={styles.vehicleSubtitle}>{vehicleRecommendation.reason}</Text>
                  {vehicleRecommendation.features && (
                    <Text style={styles.vehicleFeatures}>
                      Features: {vehicleRecommendation.features.join(', ')}
                    </Text>
                  )}
                </View>
              )}

              {canSaveAsTemplate && (
                <TouchableOpacity style={styles.saveTemplateButton} onPress={openSaveTemplate} activeOpacity={0.7}>
                  <MaterialIcons name="bookmark-border" size={18} color="#0C2D48" />
                  <Text style={styles.saveTemplateButtonText}>Save as template for repeat bookings</Text>
                </TouchableOpacity>
              )}

              {/* ADDED: Show final pricing in step 2 */}
              {calculatedPricing && (
                <View style={styles.finalPricePreview}>
                  <Text style={styles.finalPriceTitle}>Final Estimated Price</Text>
                  <Text style={styles.finalPriceAmount}>
                    USD ${calculatedPricing.totals?.total || 0}
                  </Text>
                  <Text style={styles.finalPriceNote}>
                    This includes all fees and {formData.insurance ? 'insurance' : 'no insurance'}
                  </Text>
                </View>
              )}
            </View>
          )}
        </View>
        
        <View style={styles.bottomPadding} />
      </ScrollView>

      {/* Date/Time Modal */}
      <Modal
        visible={showDateModal}
        transparent={true}
        animationType="slide"
        onRequestClose={handleDateTimeCancel}
      >
        <TouchableWithoutFeedback onPress={handleDateTimeCancel}>
          <View style={styles.modalOverlay}>
            <TouchableWithoutFeedback>
              <View style={styles.modalContent}>
                <Text style={styles.modalTitle}>Select Pickup Date & Time</Text>

                <View style={styles.modalInputContainer}>
                  <Text style={styles.modalLabel}>Date</Text>
                  <TextInput
                    style={styles.modalInput}
                    placeholder="YYYY-MM-DD"
                    value={tempDate}
                    onChangeText={setTempDate}
                    keyboardType="numbers-and-punctuation"
                  />
                  <Text style={styles.modalHelper}>Format: YYYY-MM-DD (e.g., 2024-01-15)</Text>
                </View>

                <View style={styles.modalInputContainer}>
                  <Text style={styles.modalLabel}>Time</Text>
                  <TextInput
                    style={styles.modalInput}
                    placeholder="HH:MM"
                    value={tempTime}
                    onChangeText={setTempTime}
                    keyboardType="numbers-and-punctuation"
                  />
                  <Text style={styles.modalHelper}>Format: HH:MM (e.g., 14:30 for 2:30 PM)</Text>
                </View>

                <View style={styles.modalButtons}>
                  <TouchableOpacity
                    style={[styles.modalButton, styles.modalCancelButton]}
                    onPress={handleDateTimeCancel}
                  >
                    <Text style={styles.modalCancelButtonText}>Cancel</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.modalButton, styles.modalConfirmButton]}
                    onPress={handleDateTimeConfirm}
                  >
                    <Text style={styles.modalConfirmButtonText}>Confirm</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>

      {/* Cargo Type Selection Modal */}
      <Modal
        visible={showCargoTypeModal}
        transparent={true}
        animationType="slide"
        onRequestClose={() => setShowCargoTypeModal(false)}
      >
        <TouchableWithoutFeedback onPress={() => setShowCargoTypeModal(false)}>
          <View style={styles.modalOverlay}>
            <TouchableWithoutFeedback>
              <View style={styles.selectionModalContent}>
                <View style={styles.selectionModalHeader}>
                  <Text style={styles.modalTitle}>Select Cargo Type</Text>
                  <TouchableOpacity onPress={() => setShowCargoTypeModal(false)}>
                    <MaterialIcons name="close" size={24} color="#6b7280" />
                  </TouchableOpacity>
                </View>

                {dataLoading ? (
                  <View style={styles.loadingContainer}>
                    <ActivityIndicator size="large" color="#0C2D48" />
                    <Text style={styles.loadingText}>Loading cargo types...</Text>
                  </View>
                ) : (
                  <ScrollView style={styles.selectionList}>
                    {Object.entries(cargoTypes).map(([category, categoryData]) => (
                      <View key={category} style={styles.categorySection}>
                        <Text style={styles.categoryTitle}>
                          {categoryData?.label || category.replace(/_/g, ' ').toUpperCase()}
                        </Text>
                        {(Array.isArray(categoryData) ? categoryData : categoryData?.items || []).map((item) => (
                          <TouchableOpacity
                            key={item._id}
                            style={[
                              styles.selectionItem,
                              selectedCargoType?._id === item._id && styles.selectionItemSelected
                            ]}
                            onPress={() => {
                              setSelectedCargoType(item);
                              updateField('cargoType', item.name);
                              updateField('cargoTypeId', item._id);
                              setShowCargoTypeModal(false);
                            }}
                          >
                            <View style={styles.selectionItemContent}>
                              <Text style={[
                                styles.selectionItemText,
                                selectedCargoType?._id === item._id && styles.selectionItemTextSelected
                              ]}>
                                {item.name}
                              </Text>
                              {item.description && (
                                <Text style={styles.selectionItemDescription}>
                                  {item.description}
                                </Text>
                              )}
                              {item.specialRequirements?.length > 0 && (
                                <View style={styles.requirementTags}>
                                  {item.specialRequirements.map((req, idx) => (
                                    <View key={idx} style={styles.requirementTag}>
                                      <Text style={styles.requirementTagText}>{req}</Text>
                                    </View>
                                  ))}
                                </View>
                              )}
                            </View>
                            {selectedCargoType?._id === item._id && (
                              <MaterialIcons name="check-circle" size={24} color="#0C2D48" />
                            )}
                          </TouchableOpacity>
                        ))}
                      </View>
                    ))}
                  </ScrollView>
                )}
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>

      {/* Insurance Selection Modal */}
      <Modal
        visible={showInsuranceModal}
        transparent={true}
        animationType="slide"
        onRequestClose={() => setShowInsuranceModal(false)}
      >
        <TouchableWithoutFeedback onPress={() => setShowInsuranceModal(false)}>
          <View style={styles.modalOverlay}>
            <TouchableWithoutFeedback>
              <View style={styles.selectionModalContent}>
                <View style={styles.selectionModalHeader}>
                  <Text style={styles.modalTitle}>Select Insurance Option</Text>
                  <TouchableOpacity onPress={() => setShowInsuranceModal(false)}>
                    <MaterialIcons name="close" size={24} color="#6b7280" />
                  </TouchableOpacity>
                </View>

                {dataLoading ? (
                  <View style={styles.loadingContainer}>
                    <ActivityIndicator size="large" color="#0C2D48" />
                    <Text style={styles.loadingText}>Loading insurance options...</Text>
                  </View>
                ) : (
                  <ScrollView style={styles.selectionList}>
                    {/* No Insurance Option */}
                    <TouchableOpacity
                      style={[
                        styles.selectionItem,
                        !formData.insurance && styles.selectionItemSelected
                      ]}
                      onPress={() => {
                        setSelectedInsurance(null);
                        updateField('insurance', false);
                        updateField('insuranceOption', null);
                        setShowInsuranceModal(false);
                      }}
                    >
                      <View style={styles.selectionItemContent}>
                        <Text style={[
                          styles.selectionItemText,
                          !formData.insurance && styles.selectionItemTextSelected
                        ]}>
                          No Insurance
                        </Text>
                        <Text style={styles.selectionItemDescription}>
                          Proceed without cargo insurance coverage
                        </Text>
                      </View>
                      {!formData.insurance && (
                        <MaterialIcons name="check-circle" size={24} color="#0C2D48" />
                      )}
                    </TouchableOpacity>

                    {Object.entries(insuranceOptions).map(([category, categoryData]) => (
                      <View key={category} style={styles.categorySection}>
                        <Text style={styles.categoryTitle}>
                          {categoryData?.label ||
                           (category === 'dangerous_goods' ? 'DANGEROUS GOODS' :
                           category === 'livestock' ? 'LIVESTOCK' :
                           category === 'agriculture' ? 'AGRICULTURE' :
                           category.replace(/_/g, ' ').toUpperCase())}
                        </Text>
                        {(Array.isArray(categoryData) ? categoryData : categoryData?.options || categoryData?.items || []).map((item) => (
                          <TouchableOpacity
                            key={item._id}
                            style={[
                              styles.selectionItem,
                              selectedInsurance?._id === item._id && styles.selectionItemSelected
                            ]}
                            onPress={() => {
                              setSelectedInsurance(item);
                              updateField('insurance', true);
                              updateField('insuranceOption', item);
                              setShowInsuranceModal(false);
                            }}
                          >
                            <View style={styles.selectionItemContent}>
                              <View style={styles.insuranceItemHeader}>
                                <Text style={[
                                  styles.selectionItemText,
                                  selectedInsurance?._id === item._id && styles.selectionItemTextSelected
                                ]}>
                                  {item.name}
                                </Text>
                                <View style={styles.insuranceRateBadge}>
                                  <Text style={styles.insuranceRateText}>
                                    {((item.baseRate || item.rate || 0) * 100).toFixed(2)}%
                                  </Text>
                                </View>
                              </View>
                              {item.description && (
                                <Text style={styles.selectionItemDescription}>
                                  {item.description}
                                </Text>
                              )}
                              {formData.cargoValue && (
                                <Text style={styles.insuranceEstimate}>
                                  Est. Premium: ${(parseFloat(formData.cargoValue) * (item.baseRate || item.rate || 0)).toFixed(2)}
                                </Text>
                              )}
                              <Text style={styles.insuranceCoverage}>
                                Max Premium: ${(item.calculation?.maxPremium || item.maxCoverage)?.toLocaleString() || 'N/A'}
                              </Text>
                            </View>
                            {selectedInsurance?._id === item._id && (
                              <MaterialIcons name="check-circle" size={24} color="#0C2D48" />
                            )}
                          </TouchableOpacity>
                        ))}
                      </View>
                    ))}
                  </ScrollView>
                )}
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>

      {/* Template Picker Modal */}
      <Modal
        visible={showTemplateModal}
        transparent={true}
        animationType="slide"
        onRequestClose={() => setShowTemplateModal(false)}
      >
        <TouchableWithoutFeedback onPress={() => setShowTemplateModal(false)}>
          <View style={styles.modalOverlay}>
            <TouchableWithoutFeedback>
              <View style={styles.selectionModalContent}>
                <View style={styles.selectionModalHeader}>
                  <Text style={styles.modalTitle}>Saved Routes</Text>
                  <TouchableOpacity onPress={() => setShowTemplateModal(false)}>
                    <MaterialIcons name="close" size={24} color="#6b7280" />
                  </TouchableOpacity>
                </View>
                <ScrollView style={styles.selectionList}>
                  {templates.map((template) => (
                    <TouchableOpacity
                      key={template._id}
                      style={[
                        styles.selectionItem,
                        appliedTemplate?._id === template._id && styles.selectionItemSelected
                      ]}
                      onPress={() => applyTemplate(template)}
                    >
                      <View style={styles.selectionItemContent}>
                        <Text style={styles.selectionItemText}>{template.name}</Text>
                        <Text style={styles.selectionItemDescription} numberOfLines={2}>
                          {template.pickup?.address} → {template.delivery?.address}
                        </Text>
                        <Text style={styles.selectionItemDescription}>
                          {[template.cargo?.type, template.shared && template.owner?.fullName ? `by ${template.owner.fullName}` : null]
                            .filter(Boolean).join(' • ')}
                        </Text>
                      </View>
                      <MaterialIcons name="chevron-right" size={22} color="#6b7280" />
                    </TouchableOpacity>
                  ))}
                </ScrollView>
                <TouchableOpacity
                  style={styles.manageTemplatesLink}
                  onPress={() => {
                    setShowTemplateModal(false);
                    navigation.navigate('BookingTemplates');
                  }}
                >
                  <Text style={styles.locationButton}>Manage templates</Text>
                </TouchableOpacity>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>

      {/* Save Template Modal */}
      <Modal
        visible={showSaveTemplateModal}
        transparent={true}
        animationType="fade"
        onRequestClose={() => setShowSaveTemplateModal(false)}
      >
        <TouchableWithoutFeedback onPress={() => setShowSaveTemplateModal(false)}>
          <View style={styles.modalOverlay}>
            <TouchableWithoutFeedback>
              <View style={styles.modalContent}>
                <Text style={styles.modalTitle}>Save as Template</Text>
                <View style={styles.modalInputContainer}>
                  <Text style={styles.modalLabel}>Template name</Text>
                  <TextInput
                    style={styles.modalInput}
                    placeholder="e.g., Weekly maize to Bulawayo"
                    value={templateName}
                    onChangeText={setTemplateName}
                    maxLength={80}
                  />
                  <Text style={styles.modalHelper}>
                    Saves the route, cargo and insurance choice. Dates and prices are not saved — each booking is quoted fresh.
                  </Text>
                </View>
                <View style={styles.modalButtons}>
                  <TouchableOpacity
                    style={[styles.modalButton, styles.modalCancelButton]}
                    onPress={() => setShowSaveTemplateModal(false)}
                  >
                    <Text style={styles.modalCancelButtonText}>Cancel</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.modalButton, styles.modalConfirmButton]}
                    onPress={saveTemplate}
                    disabled={savingTemplate}
                  >
                    {savingTemplate
                      ? <ActivityIndicator size="small" color="white" />
                      : <Text style={styles.modalConfirmButtonText}>Save</Text>}
                  </TouchableOpacity>
                </View>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>

      {/* Bottom Actions */}
      <View style={styles.bottomActions}>
        <View style={styles.actionButtons}>
          {step > 1 && (
            <TouchableOpacity
              style={styles.backButton}
              onPress={() => setStep(step - 1)}
              activeOpacity={0.7}
            >
              <Text style={styles.backButtonText}>Back</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            style={[
              styles.continueButton,
              ((step === 1 && !isStep1Valid) || (step === 2 && !isStep2Valid)) && styles.continueButtonDisabled
            ]}
            onPress={handleContinue}
            disabled={(step === 1 && !isStep1Valid) || (step === 2 && !isStep2Valid)}
            activeOpacity={0.7}
          >
            <Text style={styles.continueButtonText}>
              {step < 2 ? 'Continue' : 'Review Booking'}
            </Text>
            <MaterialIcons name="arrow-forward" size={20} color="white" />
          </TouchableOpacity>
        </View>
      </View>

      <LocationPickerModal
        visible={Boolean(pickerField)}
        title={pickerField === 'deliveryLocation' ? 'Set delivery point' : 'Set pickup point'}
        initialCoords={
          pickerField === 'deliveryLocation'
            ? // Open the delivery map at the pickup point when the destination
              // has none yet — the drop-off is usually near the collection, and
              // it beats starting on the phone's own GPS fix.
              locationCoords.delivery || locationCoords.pickup
            : locationCoords.pickup
        }
        initialAddress={pickerField ? formData[pickerField] : ''}
        onCancel={() => setPickerField(null)}
        onConfirm={handlePickerConfirm}
      />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#f9fafb',
  },
  header: {
    backgroundColor: '#0C2D48',
    padding: 24,
    paddingTop: 40,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  headerTitle: {
    color: 'white',
    fontSize: 24,
    fontWeight: 'bold',
    marginBottom: 16,
  },
  progressContainer: {
    gap: 8,
  },
  progressBar: {
    flexDirection: 'row',
    gap: 4,
  },
  progressStep: {
    flex: 1,
    height: 4,
    backgroundColor: '#1e4d7a',
    borderRadius: 2,
  },
  progressStepActive: {
    backgroundColor: '#60a5fa',
  },
  progressText: {
    color: 'white',
    fontSize: 14,
    opacity: 0.9,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
  },
  stepContainer: {
    gap: 20,
  },
  stepTitle: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#1f2937',
    marginBottom: 8,
  },
  inputContainer: {
    gap: 8,
    position: 'relative',
    zIndex: 1,
  },
  label: {
    fontSize: 14,
    fontWeight: '500',
    color: '#374151',
  },
  input: {
    padding: 12,
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    fontSize: 16,
    backgroundColor: 'white',
  },
  inputWithIcon: {
    position: 'relative',
  },
  inputIcon: {
    position: 'absolute',
    left: 12,
    top: 12,
    zIndex: 1,
  },
  inputWithIconPadding: {
    paddingLeft: 40,
  },
  textArea: {
    height: 80,
    textAlignVertical: 'top',
  },
  helperText: {
    fontSize: 12,
    color: '#6b7280',
  },
  photoSection: {
    gap: 12,
  },
  imagesContainer: {
    flexDirection: 'row',
    marginBottom: 8,
  },
  imageWrapper: {
    position: 'relative',
    marginRight: 12,
  },
  selectedImage: {
    width: 80,
    height: 80,
    borderRadius: 8,
  },
  removeImageButton: {
    position: 'absolute',
    top: -8,
    right: -8,
    backgroundColor: '#ef4444',
    borderRadius: 12,
    width: 24,
    height: 24,
    justifyContent: 'center',
    alignItems: 'center',
  },
  photoUpload: {
    borderWidth: 2,
    borderColor: '#d1d5db',
    borderStyle: 'dashed',
    borderRadius: 8,
    padding: 24,
    alignItems: 'center',
    backgroundColor: 'white',
  },
  photoTitle: {
    fontSize: 14,
    fontWeight: '500',
    color: '#374151',
    marginTop: 8,
  },
  photoSubtitle: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 4,
  },
  photoButton: {
    fontSize: 14,
    color: '#0C2D48',
    fontWeight: '500',
    marginTop: 12,
  },
  dateInput: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    backgroundColor: 'white',
  },
  dateInputText: {
    padding: 12,
    paddingLeft: 40,
    fontSize: 16,
    color: '#1f2937',
  },
  placeholderText: {
    color: '#9ca3af',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  modalContent: {
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 24,
    width: '100%',
    maxWidth: 400,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#1f2937',
    marginBottom: 20,
    textAlign: 'center',
  },
  modalInputContainer: {
    marginBottom: 20,
  },
  modalLabel: {
    fontSize: 14,
    fontWeight: '500',
    color: '#374151',
    marginBottom: 8,
  },
  modalInput: {
    padding: 12,
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    fontSize: 16,
    backgroundColor: 'white',
  },
  modalHelper: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 4,
  },
  modalButtons: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 8,
  },
  modalButton: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalCancelButton: {
    backgroundColor: '#f3f4f6',
    borderWidth: 1,
    borderColor: '#d1d5db',
  },
  modalCancelButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#374151',
  },
  modalConfirmButton: {
    backgroundColor: '#0C2D48',
  },
  modalConfirmButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: 'white',
  },
  locationButton: {
    fontSize: 14,
    color: '#0C2D48',
    fontWeight: '500',
  },
  routeInfo: {
    backgroundColor: '#dbeafe',
    borderWidth: 1,
    borderColor: '#bfdbfe',
    borderRadius: 8,
    padding: 16,
  },
  routeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  routeLabel: {
    fontSize: 14,
    fontWeight: '500',
    color: '#374151',
  },
  routeValue: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#0C2D48',
  },
  routeDuration: {
    fontSize: 14,
    color: '#6b7280',
  },
  vehicleRecommendation: {
    backgroundColor: '#dcfce7',
    borderWidth: 1,
    borderColor: '#bbf7d0',
    borderRadius: 8,
    padding: 16,
  },
  vehicleTitle: {
    fontSize: 14,
    fontWeight: '500',
    color: '#374151',
    marginBottom: 4,
  },
  vehicleType: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#16a34a',
  },
  vehicleSubtitle: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 4,
  },
  vehicleFeatures: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 4,
    fontStyle: 'italic',
  },
  summaryCard: {
    backgroundColor: 'white',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    padding: 16,
  },
  summarySection: {
    marginBottom: 12,
  },
  summaryLabel: {
    fontSize: 12,
    color: '#6b7280',
    marginBottom: 4,
  },
  summaryValue: {
    fontSize: 16,
    fontWeight: '500',
    color: '#1f2937',
  },
  summaryDivider: {
    height: 1,
    backgroundColor: '#e5e7eb',
    marginVertical: 8,
  },
  routeDistance: {
    fontSize: 14,
    color: '#0C2D48',
    marginTop: 4,
  },
  insuranceCard: {
    backgroundColor: 'white',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    padding: 16,
  },
  insuranceHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  insuranceContent: {
    flex: 1,
  },
  insuranceTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 4,
  },
  insuranceTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#1f2937',
  },
  insuranceDescription: {
    fontSize: 14,
    color: '#6b7280',
    marginBottom: 12,
  },
  insuranceDetails: {
    backgroundColor: '#dbeafe',
    borderRadius: 6,
    padding: 12,
  },
  insuranceDetail: {
    fontSize: 14,
    color: '#374151',
    marginBottom: 4,
  },
  detailLabel: {
    fontWeight: '600',
    color: '#1e40af',
  },
  insuranceProvider: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 4,
  },
  priceCard: {
    backgroundColor: 'white',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    padding: 16,
  },
  priceTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#1f2937',
    marginBottom: 12,
  },
  priceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  priceLabel: {
    fontSize: 14,
    color: '#6b7280',
  },
  priceValue: {
    fontSize: 14,
    fontWeight: '500',
    color: '#1f2937',
  },
  priceTotal: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
    paddingTop: 12,
    marginTop: 8,
  },
  totalLabel: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#1f2937',
  },
  totalValue: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#0C2D48',
  },
  paymentContainer: {
    gap: 12,
  },
  paymentTitle: {
    fontSize: 14,
    fontWeight: '500',
    color: '#374151',
  },
  paymentOptions: {
    gap: 8,
  },
  paymentOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 16,
    borderWidth: 2,
    borderColor: '#e5e7eb',
    borderRadius: 8,
    backgroundColor: 'white',
  },
  paymentOptionSelected: {
    borderColor: '#0C2D48',
    backgroundColor: '#f0f9ff',
  },
  radioContainer: {
    width: 20,
    height: 20,
    justifyContent: 'center',
    alignItems: 'center',
  },
  radioOuter: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#d1d5db',
    justifyContent: 'center',
    alignItems: 'center',
  },
  radioOuterSelected: {
    borderColor: '#0C2D48',
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#0C2D48',
  },
  paymentInfo: {
    flex: 1,
  },
  paymentHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 4,
  },
  paymentName: {
    fontSize: 16,
    fontWeight: '500',
    color: '#1f2937',
  },
  paymentNameSelected: {
    color: '#0C2D48',
    fontWeight: '600',
  },
  recommendedBadge: {
    backgroundColor: '#dcfce7',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 12,
  },
  recommendedText: {
    fontSize: 12,
    color: '#166534',
    fontWeight: '500',
  },
  paymentDescription: {
    fontSize: 14,
    color: '#6b7280',
  },
  selectedPaymentText: {
    fontSize: 14,
    color: '#0C2D48',
    fontWeight: '500',
    textAlign: 'center',
    marginTop: 8,
  },
  bottomPadding: {
    height: 100,
  },
  bottomActions: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: 'white',
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
    padding: 16,
  },
  actionButtons: {
    flexDirection: 'row',
    gap: 12,
  },
  backButton: {
    flex: 1,
    paddingVertical: 12,
    borderWidth: 2,
    borderColor: '#d1d5db',
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#374151',
  },
  continueButton: {
    flex: 1,
    paddingVertical: 12,
    backgroundColor: '#0C2D48',
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 8,
  },
  continueButtonDisabled: {
    backgroundColor: '#9ca3af',
  },
  continueButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: 'white',
  },
  searchResults: {
    backgroundColor: 'white',
    borderWidth: 1,
    borderColor: '#e5e7eb',
    borderRadius: 8,
    marginTop: 4,
    maxHeight: 200,
    position: 'absolute',
    top: 68,
    left: 0,
    right: 0,
    zIndex: 1000,
    elevation: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 8,
  },
  searchResultItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#f3f4f6',
  },
  searchResultTextWrap: {
    flex: 1,
  },
  searchResultText: {
    fontSize: 14,
    color: '#374151',
  },
  searchResultNote: {
    fontSize: 11,
    color: '#b45309',
    marginTop: 2,
  },
  searchStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 6,
    paddingHorizontal: 2,
  },
  searchStatusText: {
    flex: 1,
    fontSize: 12,
    color: '#6b7280',
  },
  detectedHint: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 6,
  },
  detectedHintText: {
    flex: 1,
    fontSize: 12,
    color: '#16a34a',
  },
  locationActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
    gap: 16,
  },
  detectingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  detectingText: {
    fontSize: 14,
    color: '#0C2D48',
  },
  pricePreview: {
    backgroundColor: '#f0f9ff',
    borderWidth: 1,
    borderColor: '#bfdbfe',
    borderRadius: 8,
    padding: 16,
    marginTop: 16,
  },
  pricePreviewTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#1e40af',
    marginBottom: 4,
  },
  pricePreviewAmount: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#0C2D48',
    marginBottom: 4,
  },
  pricePreviewBreakdown: {
    fontSize: 12,
    color: '#6b7280',
  },
  finalPricePreview: {
    backgroundColor: '#dcfce7',
    borderWidth: 1,
    borderColor: '#bbf7d0',
    borderRadius: 8,
    padding: 16,
    marginTop: 16,
  },
  finalPriceTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#166534',
    marginBottom: 4,
  },
  finalPriceAmount: {
    fontSize: 24,
    fontWeight: 'bold',
    color: '#0C2D48',
    marginBottom: 4,
  },
  finalPriceNote: {
    fontSize: 12,
    color: '#6b7280',
  },
  // Select Input Styles
  selectInput: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    backgroundColor: 'white',
  },
  selectInputText: {
    fontSize: 16,
    color: '#1f2937',
    flex: 1,
  },
  selectInputPlaceholder: {
    fontSize: 16,
    color: '#9ca3af',
    flex: 1,
  },
  // Cargo Type Info
  cargoTypeInfo: {
    backgroundColor: '#f0f9ff',
    borderRadius: 6,
    padding: 10,
    marginTop: 8,
  },
  cargoTypeCategory: {
    fontSize: 12,
    color: '#1e40af',
    fontWeight: '500',
  },
  cargoTypeRequirements: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 4,
  },
  // Insurance Selection Content
  insuranceSelectContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
  },
  insuranceInfo: {
    backgroundColor: '#dcfce7',
    borderRadius: 6,
    padding: 10,
    marginTop: 8,
  },
  insuranceInfoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  insuranceInfoLabel: {
    fontSize: 12,
    color: '#6b7280',
  },
  insuranceInfoValue: {
    fontSize: 12,
    fontWeight: '600',
    color: '#166534',
  },
  // Selection Modal Styles
  selectionModalContent: {
    backgroundColor: 'white',
    borderRadius: 16,
    width: '100%',
    maxHeight: '80%',
    maxWidth: 450,
  },
  selectionModalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
  },
  selectionList: {
    maxHeight: 500,
  },
  categorySection: {
    paddingVertical: 8,
  },
  categoryTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#6b7280',
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: '#f9fafb',
    letterSpacing: 0.5,
  },
  selectionItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#f3f4f6',
  },
  selectionItemSelected: {
    backgroundColor: '#f0f9ff',
  },
  selectionItemContent: {
    flex: 1,
    marginRight: 12,
  },
  selectionItemText: {
    fontSize: 16,
    color: '#1f2937',
    fontWeight: '500',
  },
  selectionItemTextSelected: {
    color: '#0C2D48',
    fontWeight: '600',
  },
  selectionItemDescription: {
    fontSize: 13,
    color: '#6b7280',
    marginTop: 2,
  },
  requirementTags: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    marginTop: 6,
  },
  requirementTag: {
    backgroundColor: '#fef3c7',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
  },
  requirementTagText: {
    fontSize: 10,
    color: '#92400e',
    fontWeight: '500',
  },
  // Insurance Modal Styles
  insuranceItemHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  insuranceRateBadge: {
    backgroundColor: '#dbeafe',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
  },
  insuranceRateText: {
    fontSize: 11,
    color: '#1e40af',
    fontWeight: '600',
  },
  insuranceEstimate: {
    fontSize: 13,
    color: '#16a34a',
    fontWeight: '600',
    marginTop: 4,
  },
  insuranceCoverage: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 2,
  },
  // Loading Styles
  loadingContainer: {
    padding: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingText: {
    fontSize: 14,
    color: '#6b7280',
    marginTop: 12,
  },
  // Booking template styles
  templateBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#eff6ff',
    borderWidth: 1,
    borderColor: '#bfdbfe',
    borderRadius: 10,
    padding: 12,
    marginBottom: 16,
    gap: 10,
  },
  templateBannerTextWrap: {
    flex: 1,
  },
  templateBannerTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: '#0C2D48',
  },
  templateBannerSubtitle: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 2,
  },
  saveTemplateButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: '#0C2D48',
    borderStyle: 'dashed',
    borderRadius: 10,
    paddingVertical: 12,
    marginBottom: 16,
  },
  saveTemplateButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#0C2D48',
  },
  manageTemplatesLink: {
    alignItems: 'center',
    paddingVertical: 14,
  },
});

export default CreateBookingScreen;