using System;
using System.Collections.Generic;
using System.Linq;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.UI;

// Hela appen. Bygger sitt eget gränssnitt när man trycker Play, så scenen kan vara tom.
// Skärmar: Start -> Chatt (anonymt), Start -> Ämnesrum -> Chatt, eller Start -> Konto -> Mina chattar -> Chatt
// Chattskärmen används till tre saker (view): "random" (slumpad), "topic" (ämnesrum) och "conv" (sparad chatt eller grupp).
// I ämnesrum skickar servern chat, typing och reaction precis som i en vanlig chatt.
[RequireComponent(typeof(NetClient))]
public class ChatApp : MonoBehaviour
{
    [Tooltip("Servern på den här datorn")]
    public string localServer = "ws://localhost:8080";

    [Tooltip("Servern på Render")]
    public string onlineServer = "wss://syncup-ptcn.onrender.com";

    const string PrefServerMode = "syncUp.serverMode";
    const string PrefServerUrl = "syncUp.serverUrl";
    static readonly string[] Reactions = { "♥", "★", "☺" }; // samma som i server/content.js

    class BubbleInfo
    {
        public GameObject row;
        public LayoutElement layout;
        public float baseWidth;
        public Text reactionsText;
        public readonly Dictionary<string, string> bySender = new Dictionary<string, string>();
    }

    // id skickas till servern, label visas
    static readonly (string id, string label)[] Interests =
    {
        ("spel", "Spel"), ("musik", "Musik"), ("sport", "Sport"), ("film", "Film & serier"), ("bocker", "Böcker"),
        ("mat", "Mat"), ("djur", "Djur"), ("resor", "Resor"), ("teknik", "Teknik"), ("konst", "Konst"),
    };
    static readonly string[] ReportReasons = { "Spam", "Elakt språk", "Olämpligt innehåll", "Annat" };
    static readonly Color Overlay = new Color(0f, 0f, 0f, 0.6f);

    const int MaxInterests = 5;
    const int MaxRows = 200;
    const float MaxBubbleWidth = 560f;
    const float TypingResendSeconds = 2.5f;
    const float TypingIdleSeconds = 3f;
    const float TypingShowSeconds = 6f;
    const float ToastSeconds = 4f;
    const int PreviewLength = 52;

    static ChatApp instance;

    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
    static void Boot()
    {
        if (instance == null) new GameObject("syncUp").AddComponent<ChatApp>();
    }

    NetClient net;
    Canvas canvas;
    AudioSource audioSource;
    AudioClip pling;

    GameObject homeScreen, authScreen, topicsScreen, lobbyScreen, chatScreen;
    GameObject reportDialog, newConvDialog, groupDialog, toast;
    GameObject entryScreen; // dit vi går tillbaka om anslutningen bryts

    InputField serverInput, userInput, passInput, chatInput;
    InputField newConvNames, newConvTitle, groupTitleInput, groupAddInput;
    Text homeStatus, authStatus, chatName, chatMeta, avatarLetter, typingText, reportTitle, leaveLabel;
    Text lobbyName, lobbyMeta, lobbyAvatar, newConvStatus, groupCount, groupStatus, leaveGroupLabel, toastText;
    Button botBtn, iceBtn, nextBtn, reportBtn, groupBtn, sendBtn;
    ScrollRect scroll;
    RectTransform content, lobbyContent;
    Transform groupMembersGrid;

    readonly HashSet<string> chosenInterests = new HashSet<string>();
    readonly Dictionary<string, Button> interestButtons = new Dictionary<string, Button>();
    readonly Dictionary<string, Text> topicLabels = new Dictionary<string, Text>();
    readonly Dictionary<string, int> topicCounts = new Dictionary<string, int>();
    readonly Dictionary<int, BubbleInfo> bubbles = new Dictionary<int, BubbleInfo>();
    Button localBtn, onlineBtn;
    GameObject picker;

    string serverMode = "local";
    int scrollFrames;
    int online;
    bool canReport;
    string myName;
    string mode;            // "anon" eller "account"
    string view;            // "random", "topic", "conv" eller null
    string partner;
    string lastPartner;     // går att rapportera även efter att personen lämnat
    bool partnerIsBot;
    string lastBubbleSender;
    string kickedReason;
    Msg pendingHello;

    string topic;           // ämnesrummet man är i
    string pendingTopic;    // rummet man valde innan man var ansluten
    int topicCount;
    string lastOtherSender; // den man rapporterar i ett ämnesrum

    // Sparade chattar
    List<ConvSummary> convs = new List<ConvSummary>();
    string convId;
    bool convGroup;
    string convTitle = "";
    string[] convMembers = new string[0];
    string convOwner = "";
    bool confirmLeaveGroup;

    float typingSentAt = -1f;
    string typingChat;      // den sparade chatt som "skriver..." skickades till
    float lastKeystrokeAt;
    float partnerTypingUntil;
    float toastUntil;
    Action toastAction;

    void Awake()
    {
        if (instance != null && instance != this)
        {
            Destroy(gameObject);
            return;
        }
        instance = this;
        Application.runInBackground = true; // två fönster ska kunna chatta med varandra

        net = GetComponent<NetClient>();
        net.OnConnected += HandleConnected;
        net.OnDisconnected += HandleDisconnected;
        net.OnMessage += HandleMessage;

        EnsureCamera();
        SetUpSound();
        BuildUI();
        ShowScreen(homeScreen);
    }

    void Start()
    {
        EnsureEventSystem();
    }

    void OnDestroy()
    {
        if (instance == this) instance = null;
        if (net != null)
        {
            net.OnConnected -= HandleConnected;
            net.OnDisconnected -= HandleDisconnected;
            net.OnMessage -= HandleMessage;
        }
    }

    void Update()
    {
        if (typingText == null) return;
        if (typingSentAt >= 0f && Time.unscaledTime - lastKeystrokeAt > TypingIdleSeconds) StopTyping();
        if (typingText.text.Length > 0 && Time.unscaledTime > partnerTypingUntil) SetPartnerTyping(false);
        if (toast.activeSelf && Time.unscaledTime > toastUntil) toast.SetActive(false);
    }

    void LateUpdate()
    {
        // Layouten räknas om först nästa frame, därför scrollas det ner två gånger
        if (scrollFrames > 0 && scroll != null)
        {
            scrollFrames--;
            Canvas.ForceUpdateCanvases();
            scroll.verticalNormalizedPosition = 0f;
        }
    }

    void EnsureCamera()
    {
        if (Camera.allCamerasCount > 0) return;
        var cam = new GameObject("Camera").AddComponent<Camera>();
        cam.clearFlags = CameraClearFlags.SolidColor;
        cam.backgroundColor = Ui.Bg;
    }

    void EnsureEventSystem()
    {
        if (EventSystem.current != null) return;
        var go = new GameObject("EventSystem", typeof(EventSystem));
#if ENABLE_INPUT_SYSTEM && !ENABLE_LEGACY_INPUT_MANAGER
        go.AddComponent<UnityEngine.InputSystem.UI.InputSystemUIInputModule>();
#else
        go.AddComponent<StandaloneInputModule>();
#endif
    }

    static bool EnterPressed()
    {
#if ENABLE_INPUT_SYSTEM && !ENABLE_LEGACY_INPUT_MANAGER
        var kb = UnityEngine.InputSystem.Keyboard.current;
        return kb != null && (kb.enterKey.wasPressedThisFrame || kb.numpadEnterKey.wasPressedThisFrame);
#else
        return Input.GetKeyDown(KeyCode.Return) || Input.GetKeyDown(KeyCode.KeypadEnter);
#endif
    }

    void SetUpSound()
    {
        if (FindAnyObjectByType<AudioListener>() == null) gameObject.AddComponent<AudioListener>();
        audioSource = gameObject.AddComponent<AudioSource>();
        audioSource.playOnAwake = false;

        // Ett kort pling, 880 Hz som tonar ut
        const int rate = 44100;
        const float seconds = 0.25f;
        var samples = new float[(int)(rate * seconds)];
        for (int i = 0; i < samples.Length; i++)
        {
            float t = (float)i / rate;
            samples[i] = Mathf.Sin(2f * Mathf.PI * 880f * t) * Mathf.Exp(-t * 18f) * 0.3f;
        }
        pling = AudioClip.Create("Pling", samples.Length, 1, rate, false);
        pling.SetData(samples, 0);
    }

    void Notify()
    {
        if (!Application.isFocused) audioSource.PlayOneShot(pling);
    }

    // Bygga gränssnittet

    void BuildUI()
    {
        var canvasObject = new GameObject("Canvas", typeof(Canvas), typeof(CanvasScaler), typeof(GraphicRaycaster));
        canvasObject.transform.SetParent(transform, false);
        canvas = canvasObject.GetComponent<Canvas>();
        canvas.renderMode = RenderMode.ScreenSpaceOverlay;

        var scaler = canvasObject.GetComponent<CanvasScaler>();
        scaler.uiScaleMode = CanvasScaler.ScaleMode.ScaleWithScreenSize;
        scaler.referenceResolution = new Vector2(1280f, 720f);
        scaler.screenMatchMode = CanvasScaler.ScreenMatchMode.MatchWidthOrHeight;
        scaler.matchWidthOrHeight = 0.5f;

        BuildHome();
        BuildAuth();
        BuildTopics();
        BuildLobby();
        BuildChat();
        BuildReportDialog();
        BuildNewConvDialog();
        BuildGroupDialog();
        BuildToast();
    }

    void BuildHome()
    {
        homeScreen = Ui.Screen(canvas.transform, "Start", Ui.Warm);
        Transform card = Ui.Card(homeScreen.transform, 520f, color: Ui.WarmCard);

        Ui.Label(card, "syncUp", 42, TextAnchor.MiddleCenter, Ui.TextColor, bold: true);
        Ui.Label(card, "Chatta med någon ny.", 18, TextAnchor.MiddleCenter, Ui.Muted);
        Ui.Spacer(card, 6f);

        Ui.Label(card, "Server", 15, TextAnchor.MiddleLeft, Ui.Muted);
        Transform modes = Ui.Row(card);
        localBtn = Ui.Chip(modes, "Den här datorn", () => SetServerMode("local"));
        onlineBtn = Ui.Chip(modes, "Online", () => SetServerMode("online"));
        serverInput = Ui.Input(card, "ws://localhost:8080", false, 100, 46f);
        serverInput.onEndEdit.AddListener(url => PlayerPrefs.SetString(PrefServerUrl, url.Trim()));
        LoadServerChoice();

        Ui.Label(card, "Intressen", 15, TextAnchor.MiddleLeft, Ui.Muted);
        Transform grid = Ui.Grid(card, 4, new Vector2(109f, 34f), 8f);
        foreach (var (id, label) in Interests)
        {
            string interest = id;
            interestButtons[id] = Ui.Chip(grid, label, () => ToggleInterest(interest));
        }
        Ui.Spacer(card, 8f);

        Ui.Button(card, "Chatta anonymt", Ui.Coral, StartAnonymous, 19, 50f);
        Transform more = Ui.Row(card);
        Ui.Button(more, "Ämnesrum", Ui.Glass, () => ShowScreen(topicsScreen), 19, 50f);
        Ui.Button(more, "Logga in", Ui.Glass, OpenAuth, 19, 50f);

        homeStatus = Ui.Label(card, "", 16, TextAnchor.MiddleCenter, Ui.Warning);
    }

    void BuildTopics()
    {
        topicsScreen = Ui.Screen(canvas.transform, "Ämnesrum", Ui.Warm);
        Transform card = Ui.Card(topicsScreen.transform, 520f, color: Ui.WarmCard);

        Ui.Label(card, "Ämnesrum", 34, TextAnchor.MiddleCenter, Ui.TextColor, bold: true);
        Ui.Label(card, "Öppna rum där alla som gillar samma sak kan prata.", 16, TextAnchor.MiddleCenter, Ui.Muted);
        Ui.Spacer(card, 6f);

        Transform grid = Ui.Grid(card, 2, new Vector2(226f, 50f), 8f);
        foreach (var (id, label) in Interests)
        {
            string chosen = id;
            Button button = Ui.Button(grid, label, Ui.Glass, () => ChooseTopic(chosen), 18, 50f);
            topicLabels[id] = button.GetComponentInChildren<Text>();
        }
        Ui.Spacer(card, 6f);
        Ui.Button(card, "Tillbaka", Color.clear, () => ShowScreen(mode == "account" ? lobbyScreen : homeScreen), 17, 40f)
            .GetComponentInChildren<Text>().color = Ui.Muted;
    }

    void BuildAuth()
    {
        authScreen = Ui.Screen(canvas.transform, "Konto", Ui.Warm);
        Transform card = Ui.Card(authScreen.transform, 460f, color: Ui.WarmCard);

        Ui.Label(card, "Logga in", 34, TextAnchor.MiddleCenter, Ui.TextColor, bold: true);
        Ui.Label(card, "Med konto kan du spara chattar och skapa grupper.", 16, TextAnchor.MiddleCenter, Ui.Muted);
        Ui.Spacer(card, 6f);

        userInput = Ui.Input(card, "Användarnamn", false, 16, 48f);
        passInput = Ui.Input(card, "Lösenord", true, 64, 48f);
        Ui.Spacer(card, 6f);

        Ui.Button(card, "Logga in", Ui.Coral, () => SubmitAuth("login"), 19, 50f);
        Ui.Button(card, "Skapa konto", Ui.Green, () => SubmitAuth("register"), 19, 50f);
        Ui.Button(card, "Tillbaka", Color.clear, () => ShowScreen(homeScreen), 17, 40f)
            .GetComponentInChildren<Text>().color = Ui.Muted;

        authStatus = Ui.Label(card, "", 16, TextAnchor.MiddleCenter, Ui.Warning);
    }

    // Inloggad: listan med sparade chattar
    void BuildLobby()
    {
        const float topHeight = 64f;
        lobbyScreen = Ui.Screen(canvas.transform, "Mina chattar", Ui.Bg);

        RectTransform top = Ui.Bar(lobbyScreen.transform, true, topHeight);
        lobbyAvatar = Ui.Avatar(top, 42f);
        Transform who = Ui.Stack(top);
        Ui.Size(who, 60f).flexibleWidth = 1f;
        lobbyName = Ui.Label(who, "", 19, TextAnchor.MiddleLeft, Ui.TextColor, bold: true);
        lobbyMeta = Ui.Label(who, "", 14, TextAnchor.MiddleLeft, Ui.Muted);
        TopButton(top, "Ny chatt", Ui.Accent, OpenNewConv, 104f);
        TopButton(top, "Slumpa", Ui.Coral, StartRandom, 92f);
        TopButton(top, "Ämnesrum", Ui.Neutral, () => ShowScreen(topicsScreen), 112f);
        TopButton(top, "Logga ut", Ui.Neutral, LogOut, 98f);

        lobbyContent = ScrollList(lobbyScreen.transform, 0f, topHeight, 240, 6f, out _);
    }

    void BuildChat()
    {
        const float topHeight = 64f, bottomHeight = 68f, typingHeight = 24f;
        chatScreen = Ui.Screen(canvas.transform, "Chatt", Ui.Bg);

        RectTransform top = Ui.Bar(chatScreen.transform, true, topHeight);
        avatarLetter = Ui.Avatar(top, 42f);
        Transform who = Ui.Stack(top);
        Ui.Size(who, 60f).flexibleWidth = 1f;
        chatName = Ui.Label(who, "", 19, TextAnchor.MiddleLeft, Ui.TextColor, bold: true);
        chatMeta = Ui.Label(who, "", 14, TextAnchor.MiddleLeft, Ui.Muted);
        botBtn = TopButton(top, "Bot", Ui.Purple, OnBot, 64f);
        iceBtn = TopButton(top, "Fråga", Ui.Amber, OnIcebreaker, 76f);
        nextBtn = TopButton(top, "Nästa", Ui.Accent, OnNext, 82f);
        groupBtn = TopButton(top, "Gruppen", Ui.Green, OpenGroupDialog, 96f);
        reportBtn = TopButton(top, "Rapportera", Ui.Red, OnReport, 112f);
        leaveLabel = TopButton(top, "Lämna", Ui.Neutral, OnLeave, 92f).GetComponentInChildren<Text>();

        RectTransform bottom = Ui.Bar(chatScreen.transform, false, bottomHeight);
        chatInput = Ui.Input(bottom, "Skriv ett meddelande...", false, 300, 48f, 24f);
        chatInput.onEndEdit.AddListener(OnChatEndEdit);
        chatInput.onValueChanged.AddListener(OnChatTyping);
        chatInput.GetComponent<LayoutElement>().flexibleWidth = 1f;
        sendBtn = Ui.Button(bottom, "Skicka", Ui.Accent, SendChat, 17, 48f, 24f);
        Ui.Size(sendBtn, 100f);

        // "X skriver..." precis ovanför textrutan
        typingText = Ui.Label(chatScreen.transform, "", 14, TextAnchor.MiddleLeft, Ui.Muted);
        var typingRect = typingText.rectTransform;
        typingRect.anchorMin = new Vector2(0f, 0f);
        typingRect.anchorMax = new Vector2(1f, 0f);
        typingRect.pivot = new Vector2(0.5f, 0f);
        typingRect.offsetMin = new Vector2(24f, bottomHeight);
        typingRect.offsetMax = new Vector2(-24f, bottomHeight + typingHeight);

        content = ScrollList(chatScreen.transform, bottomHeight + typingHeight, topHeight, 20, 3f, out scroll);
    }

    Button TopButton(Transform bar, string label, Color color, UnityEngine.Events.UnityAction onClick, float width)
    {
        Button button = Ui.Button(bar, label, color, onClick, 15, 38f);
        Ui.Size(button, width);
        return button;
    }

    // En lista som går att scrolla, mellan fälten högst upp och längst ner
    RectTransform ScrollList(Transform parent, float bottomOffset, float topOffset, int sidePadding, float spacing, out ScrollRect scrollRect)
    {
        var scrollObject = new GameObject("Lista", typeof(RectTransform), typeof(ScrollRect));
        scrollObject.transform.SetParent(parent, false);
        var rect = (RectTransform)scrollObject.transform;
        rect.anchorMin = Vector2.zero;
        rect.anchorMax = Vector2.one;
        rect.offsetMin = new Vector2(0f, bottomOffset);
        rect.offsetMax = new Vector2(0f, -topOffset);

        var viewport = new GameObject("Viewport", typeof(RectTransform), typeof(RectMask2D), typeof(Image));
        viewport.transform.SetParent(scrollObject.transform, false);
        Ui.Stretch((RectTransform)viewport.transform);
        viewport.GetComponent<Image>().color = new Color(0f, 0f, 0f, 0.01f); // annars går det inte att scrolla med musen

        var contentObject = new GameObject("Innehåll", typeof(RectTransform), typeof(VerticalLayoutGroup), typeof(ContentSizeFitter));
        contentObject.transform.SetParent(viewport.transform, false);
        var list = (RectTransform)contentObject.transform;
        list.anchorMin = new Vector2(0f, 1f);
        list.anchorMax = new Vector2(1f, 1f);
        list.pivot = new Vector2(0.5f, 1f);
        list.anchoredPosition = Vector2.zero;
        list.sizeDelta = Vector2.zero;

        var layout = contentObject.GetComponent<VerticalLayoutGroup>();
        layout.padding = new RectOffset(sidePadding, sidePadding, 14, 10);
        layout.spacing = spacing;
        layout.childAlignment = TextAnchor.UpperLeft;
        layout.childControlWidth = true;
        layout.childControlHeight = true;
        layout.childForceExpandWidth = true;
        layout.childForceExpandHeight = false;
        contentObject.GetComponent<ContentSizeFitter>().verticalFit = ContentSizeFitter.FitMode.PreferredSize;

        scrollRect = scrollObject.GetComponent<ScrollRect>();
        scrollRect.viewport = (RectTransform)viewport.transform;
        scrollRect.content = list;
        scrollRect.horizontal = false;
        scrollRect.vertical = true;
        scrollRect.movementType = ScrollRect.MovementType.Clamped;
        scrollRect.scrollSensitivity = 30f;
        return list;
    }

    // Mörk bakgrund med ett kort i mitten
    Transform Dialog(string name, float width, out GameObject dialog)
    {
        dialog = Ui.Screen(canvas.transform, name, Overlay);
        dialog.SetActive(false);
        return Ui.Card(dialog.transform, width, 24, 8f);
    }

    static void CloseButton(Transform card, string label, UnityEngine.Events.UnityAction onClick)
    {
        Ui.Button(card, label, Color.clear, onClick, 16, 38f).GetComponentInChildren<Text>().color = Ui.Muted;
    }

    // Ett textfält och en knapp bredvid varandra
    InputField InputWithButton(Transform card, string placeholder, int limit, string label, Color color, UnityEngine.Events.UnityAction onClick)
    {
        Transform row = Ui.Row(card);
        row.GetComponent<HorizontalLayoutGroup>().childForceExpandWidth = false;
        InputField input = Ui.Input(row, placeholder, false, limit, 42f);
        Ui.Size(input).flexibleWidth = 1f;
        Ui.Size(Ui.Button(row, label, color, onClick, 15, 42f), 110f);
        return input;
    }

    void BuildReportDialog()
    {
        Transform card = Dialog("Rapportera", 380f, out reportDialog);
        reportTitle = Ui.Label(card, "Rapportera", 22, TextAnchor.MiddleCenter, Ui.TextColor, bold: true);
        Ui.Label(card, "Välj orsak:", 16, TextAnchor.MiddleCenter, Ui.Muted);
        foreach (string reason in ReportReasons)
        {
            string chosen = reason;
            Ui.Button(card, reason, Ui.Red, () => SendReport(chosen), 17, 44f);
        }
        CloseButton(card, "Avbryt", () => reportDialog.SetActive(false));
    }

    void BuildNewConvDialog()
    {
        Transform card = Dialog("Ny chatt", 420f, out newConvDialog);
        Ui.Label(card, "Ny chatt", 22, TextAnchor.MiddleCenter, Ui.TextColor, bold: true);
        Ui.Label(card, "Skriv ett användarnamn. Flera namn med komma blir en grupp.", 15, TextAnchor.MiddleCenter, Ui.Muted);
        newConvNames = Ui.Input(card, "t.ex. anna, bea", false, 200, 46f);
        newConvTitle = Ui.Input(card, "Gruppnamn (valfritt)", false, 30, 46f);
        Ui.Button(card, "Starta chatt", Ui.Accent, SubmitNewConv, 17, 46f);
        CloseButton(card, "Avbryt", () => newConvDialog.SetActive(false));
        newConvStatus = Ui.Label(card, "", 15, TextAnchor.MiddleCenter, Ui.Warning);
    }

    // Byta namn, se och ta bort medlemmar, lägga till och lämna
    void BuildGroupDialog()
    {
        Transform card = Dialog("Gruppen", 440f, out groupDialog);
        Ui.Label(card, "Gruppen", 22, TextAnchor.MiddleCenter, Ui.TextColor, bold: true);
        groupTitleInput = InputWithButton(card, "Gruppnamn", 30, "Byt namn", Ui.Accent, RenameGroup);
        groupCount = Ui.Label(card, "", 14, TextAnchor.MiddleLeft, Ui.Muted);
        groupMembersGrid = Ui.Grid(card, 2, new Vector2(192f, 34f), 8f);
        groupAddInput = InputWithButton(card, "Användarnamn", 16, "Lägg till", Ui.Green, AddToGroup);
        groupStatus = Ui.Label(card, "", 15, TextAnchor.MiddleCenter, Ui.Warning);
        leaveGroupLabel = Ui.Button(card, "Lämna gruppen", Ui.Red, LeaveGroup, 16, 42f).GetComponentInChildren<Text>();
        CloseButton(card, "Stäng", () => groupDialog.SetActive(false));
    }

    // Liten ruta längst ner, t.ex. när någon skriver i en annan chatt. Klick öppnar chatten.
    void BuildToast()
    {
        toast = new GameObject("Notis", typeof(RectTransform), typeof(Image), typeof(Button));
        toast.transform.SetParent(canvas.transform, false);
        var rt = (RectTransform)toast.transform;
        rt.anchorMin = rt.anchorMax = new Vector2(0.5f, 0f);
        rt.pivot = new Vector2(0.5f, 0f);
        rt.anchoredPosition = new Vector2(0f, 100f);
        rt.sizeDelta = new Vector2(520f, 48f);

        var image = toast.GetComponent<Image>();
        image.color = Ui.Accent;
        Ui.Round(image, 14f);
        var button = toast.GetComponent<Button>();
        button.targetGraphic = image;
        button.onClick.AddListener(OnToastClick);

        toastText = Ui.Label(toast.transform, "", 16, TextAnchor.MiddleCenter, Ui.TextColor);
        Ui.Stretch(toastText.rectTransform, 16f, 4f);
        toast.SetActive(false);
    }

    void ShowScreen(GameObject screen)
    {
        homeScreen.SetActive(screen == homeScreen);
        authScreen.SetActive(screen == authScreen);
        topicsScreen.SetActive(screen == topicsScreen);
        lobbyScreen.SetActive(screen == lobbyScreen);
        chatScreen.SetActive(screen == chatScreen);
        reportDialog.SetActive(false);
        newConvDialog.SetActive(false);
        groupDialog.SetActive(false);
        toast.transform.SetAsLastSibling();
    }

    void ShowToast(string text, Action onClick)
    {
        toastText.text = Shorten(text, 60);
        toastAction = onClick;
        toast.SetActive(true);
        toast.transform.SetAsLastSibling();
        toastUntil = Time.unscaledTime + ToastSeconds;
    }

    void OnToastClick()
    {
        toast.SetActive(false);
        Action action = toastAction;
        toastAction = null;
        action?.Invoke();
    }

    // Start och anslutning

    void LoadServerChoice()
    {
        SetServerMode(PlayerPrefs.GetString(PrefServerMode, "local"), keepSavedUrl: true);
    }

    // Fyller i adressen, men den går att ändra, t.ex. till en annan dator i nätverket
    void SetServerMode(string mode, bool keepSavedUrl = false)
    {
        serverMode = mode == "online" ? "online" : "local";
        Ui.SetChip(localBtn, serverMode == "local");
        Ui.SetChip(onlineBtn, serverMode == "online");
        PlayerPrefs.SetString(PrefServerMode, serverMode);

        string saved = PlayerPrefs.GetString(PrefServerUrl, "");
        serverInput.text = keepSavedUrl && saved.Length > 0 ? saved : DefaultServerUrl();
        PlayerPrefs.SetString(PrefServerUrl, serverInput.text);
    }

    string DefaultServerUrl() => serverMode == "online" ? onlineServer : localServer;

    void ToggleInterest(string id)
    {
        if (chosenInterests.Contains(id)) chosenInterests.Remove(id);
        else if (chosenInterests.Count < MaxInterests) chosenInterests.Add(id);
        Ui.SetChip(interestButtons[id], chosenInterests.Contains(id));
    }

    void StartAnonymous()
    {
        pendingTopic = null;
        BeginConnect(new Msg { type = "anon" }, homeScreen);
    }

    // Inloggad går man direkt in i rummet. Annars ansluter man anonymt först och rummet väljs när servern svarat.
    void ChooseTopic(string id)
    {
        if (myName != null)
        {
            EnterTopic(id);
            return;
        }
        pendingTopic = id;
        BeginConnect(new Msg { type = "anon" }, homeScreen);
        ShowScreen(homeScreen); // där syns "Ansluter..."
    }

    void OpenAuth()
    {
        authStatus.text = "";
        ShowScreen(authScreen);
    }

    void SubmitAuth(string type)
    {
        string name = userInput.text.Trim();
        string password = passInput.text;

        if (name.Length < 3)
        {
            authStatus.text = "Skriv ett användarnamn med minst 3 tecken.";
            return;
        }
        if (password.Length == 0 || (type == "register" && password.Length < 6))
        {
            authStatus.text = type == "register" ? "Lösenordet måste vara minst 6 tecken." : "Skriv ditt lösenord.";
            return;
        }

        pendingTopic = null;
        BeginConnect(new Msg { type = type, name = name, password = password }, authScreen);
    }

    void BeginConnect(Msg hello, GameObject entry)
    {
        entryScreen = entry;
        pendingHello = hello;
        kickedReason = null;

        string url = serverInput.text.Trim();
        if (url.Length == 0) url = DefaultServerUrl();
        if (url.StartsWith("http://")) url = "ws://" + url.Substring("http://".Length);
        else if (url.StartsWith("https://")) url = "wss://" + url.Substring("https://".Length);
        else if (!url.StartsWith("ws://") && !url.StartsWith("wss://")) url = "ws://" + url;

        SetEntryStatus("Ansluter...");
        net.Connect(url);
    }

    void SetEntryStatus(string text)
    {
        homeStatus.text = entryScreen == homeScreen ? text : "";
        authStatus.text = entryScreen == authScreen ? text : "";
    }

    void HandleConnected()
    {
        if (pendingHello == null) return;
        net.Send(pendingHello);
        pendingHello = null;
    }

    void HandleDisconnected(string reason)
    {
        ResetSession();
        ShowScreen(entryScreen != null ? entryScreen : homeScreen);
        if (kickedReason != null) reason = kickedReason;
        SetEntryStatus(string.IsNullOrEmpty(reason) ? "Anslutningen avbröts." : reason);
    }

    void LogOut()
    {
        net.Close();
        ResetSession();
        homeStatus.text = "";
        authStatus.text = "";
        ShowScreen(homeScreen);
    }

    // Var man hamnar i chattskärmen

    void StartRandom()
    {
        LeaveChatState();
        view = "random";
        ClearChat();
        ShowScreen(chatScreen);
        RefreshChatUi();
        net.Send(new Msg { type = "find", interests = chosenInterests.ToArray() });
    }

    void EnterTopic(string id)
    {
        LeaveChatState();
        view = "topic";
        topic = id;
        ClearChat();
        ShowScreen(chatScreen);
        AddSystem("Går in i rummet...");
        RefreshChatUi();
        net.Send(new Msg { type = "topic_join", topic = id });
    }

    void OpenConv(string id)
    {
        if (view == "random" || view == "topic") net.Send(new Msg { type = "leave" });
        LeaveChatState();
        view = "conv";
        convId = id;
        ClearChat();
        ShowScreen(chatScreen);
        AddSystem("Hämtar chatten...");
        RefreshChatUi();
        net.Send(new Msg { type = "conv_open", chat = id });
    }

    // Glömmer allt om chatten man var i (men skickar inget till servern)
    void LeaveChatState()
    {
        StopTyping();
        SetPartnerTyping(false);
        view = null;
        partner = null;
        partnerIsBot = false;
        canReport = false;
        topic = null;
        topicCount = 0;
        lastOtherSender = null;
        convId = null;
        convGroup = false;
        convTitle = "";
        convMembers = new string[0];
        convOwner = "";
    }

    void BackToLobby()
    {
        LeaveChatState();
        ClearChat();
        RenderLobby();
        ShowScreen(lobbyScreen);
        RefreshChatUi();
    }

    // Anonyma kopplas ner och kommer till startskärmen, inloggade kommer tillbaka till sina chattar
    void OnLeave()
    {
        if (mode == "account")
        {
            if (view == "random" || view == "topic") net.Send(new Msg { type = "leave" });
            BackToLobby();
            return;
        }
        net.Close();
        ResetSession();
        homeStatus.text = "";
        authStatus.text = "";
        ShowScreen(homeScreen);
    }

    void OnNext()
    {
        ClearChat();
        StopTyping();
        SetPartnerTyping(false);
        canReport = false;
        net.Send(new Msg { type = "next" });
    }

    void OnBot()
    {
        net.Send(new Msg { type = "bot" });
    }

    void OnIcebreaker()
    {
        net.Send(new Msg { type = "icebreaker" });
    }

    // I ett ämnesrum rapporteras den som senast skrev något
    void OnReport()
    {
        reportTitle.text = "Rapportera " + (view == "topic" ? lastOtherSender : lastPartner);
        reportDialog.SetActive(true);
        reportDialog.transform.SetAsLastSibling();
    }

    void SendReport(string reason)
    {
        net.Send(new Msg { type = "report", reason = reason, target = view == "topic" ? lastOtherSender : "" });
        reportDialog.SetActive(false);
    }

    // Skriva

    void OnChatEndEdit(string _)
    {
        // onEndEdit körs även när fältet tappar fokus
        if (EnterPressed()) SendChat();
    }

    void SendChat()
    {
        string text = chatInput.text.Trim();
        if (text.Length == 0 || !CanWrite) return;
        if (view == "conv") net.Send(new Msg { type = "conv_send", chat = convId, text = text });
        else net.Send(new Msg { type = "chat", text = text });
        StopTyping();
        chatInput.text = "";
        chatInput.ActivateInputField();
    }

    // I en sparad chatt skickas chattens id med
    void OnChatTyping(string value)
    {
        if (!CanWrite || value.Length == 0) return;
        lastKeystrokeAt = Time.unscaledTime;
        string chat = view == "conv" ? convId : null;
        if (typingSentAt < 0f || Time.unscaledTime - typingSentAt > TypingResendSeconds || chat != typingChat)
        {
            typingSentAt = Time.unscaledTime;
            typingChat = chat;
            net.Send(new Msg { type = "typing", on = true, chat = chat });
        }
    }

    void StopTyping()
    {
        if (typingSentAt < 0f) return;
        typingSentAt = -1f;
        net.Send(new Msg { type = "typing", on = false, chat = typingChat });
        typingChat = null;
    }

    // I ämnesrum och grupper skickar servern med vem som skriver
    void SetPartnerTyping(bool on, string who = null)
    {
        string name = string.IsNullOrEmpty(who) ? partner : who;
        typingText.text = on && name != null ? name + " skriver..." : "";
        if (on) partnerTypingUntil = Time.unscaledTime + TypingShowSeconds;
    }

    bool CanWrite => view == "conv" ? convId != null : view == "topic" || partner != null;

    // Meddelanden från servern

    void HandleMessage(Msg m)
    {
        switch (m.type)
        {
            case "welcome":
                myName = m.name;
                mode = "anon";
                SetEntryStatus("");
                if (pendingTopic != null)
                {
                    string chosen = pendingTopic;
                    pendingTopic = null;
                    EnterTopic(chosen);
                }
                else
                {
                    StartRandom();
                }
                AddSystem("Du är " + myName + ".");
                break;

            case "auth_ok":
                myName = m.name;
                mode = "account";
                SetEntryStatus("");
                passInput.text = "";
                RenderLobby();
                ShowScreen(lobbyScreen);
                break;

            case "auth_error":
                net.Close();
                ShowScreen(authScreen);
                authStatus.text = m.error;
                break;

            case "topics":
                if (m.topics == null) break;
                foreach (TopicCount t in m.topics) topicCounts[t.id] = t.count;
                RefreshTopicLabels();
                break;

            case "topic_joined":
                if (view != "topic" || m.topic != topic) break;
                topicCount = m.count;
                ClearChat();
                if (m.history != null)
                {
                    foreach (HistoryItem h in m.history)
                    {
                        if (h.sender != myName) lastOtherSender = h.sender;
                        AddChat(h.sender, h.text, h.id, showName: true);
                    }
                    if (m.history.Length > 0) AddSystem("Det här skrevs innan du kom.");
                }
                AddSystem(topicCount > 1 ? "Du är i rummet med " + (topicCount - 1) + " till. Säg hej!" : "Du är först här. Säg hej så fort någon kommer!");
                RefreshChatUi();
                chatInput.ActivateInputField();
                break;

            case "topic_presence":
                if (view != "topic") break;
                topicCount = m.count;
                AddSystem(m.name + (m.on ? " kom in." : " gick."));
                RefreshChatUi();
                break;

            case "searching":
                if (view != "random") break;
                partner = null;
                canReport = false;
                RefreshChatUi();
                AddSystem("Söker...");
                break;

            case "matched":
                if (view != "random") break; // man hann gå tillbaka innan matchningen kom
                partner = m.partner;
                lastPartner = m.partner;
                partnerIsBot = m.bot;
                canReport = !m.bot;
                ClearChat();
                AddSystem("Ansluten till " + partner + ".");
                if (m.common != null && m.common.Length > 0)
                    AddSystem("Gemensamt: " + string.Join(", ", m.common.Select(InterestLabel)).ToLower() + ".");
                RefreshChatUi();
                chatInput.ActivateInputField();
                break;

            case "chat":
                if (view != "random" && view != "topic") break;
                if (m.sender != myName)
                {
                    SetPartnerTyping(false);
                    Notify();
                    if (view == "topic")
                    {
                        lastOtherSender = m.sender;
                        RefreshChatUi();
                    }
                }
                AddChat(m.sender, m.text, m.id, showName: view == "topic");
                break;

            case "reaction":
                SetReaction(m.id, m.sender, m.text);
                break;

            case "typing":
            {
                // chat är satt när någon skriver i en sparad chatt, då syns det bara om man har den öppen
                bool here = string.IsNullOrEmpty(m.chat) ? view != "conv" : view == "conv" && convId == m.chat;
                if (here) SetPartnerTyping(m.on, m.sender);
                break;
            }

            case "icebreaker":
                AddIcebreaker(m.sender, m.text);
                break;

            case "partner_left":
                if (view != "random") break;
                AddSystem(partner + " lämnade.");
                partner = null;
                SetPartnerTyping(false);
                RefreshChatUi();
                break;

            case "convs":
                OnConvList(m.list);
                break;

            case "conv_history":
                OnConvHistory(m);
                break;

            case "conv_msg":
                OnConvMessage(m);
                break;

            case "conv_error":
                if (newConvDialog.activeSelf) newConvStatus.text = m.error;
                else if (groupDialog.activeSelf) groupStatus.text = m.error;
                else if (view == "conv") AddSystem(m.error);
                else ShowToast(m.error, null);
                break;

            case "info":
                if (chatScreen.activeSelf) AddSystem(m.text);
                else ShowToast(m.text, null);
                break;

            case "announce":
                if (chatScreen.activeSelf) AddNotice("Meddelande från admin", m.text);
                else ShowToast("Från admin: " + m.text, null);
                Notify();
                break;

            case "kicked":
                kickedReason = m.text;
                break;

            case "online":
                online = m.online;
                RefreshChatUi();
                RenderLobbyMeta();
                break;
        }
    }

    static string InterestLabel(string id)
    {
        foreach (var (key, label) in Interests)
            if (key == id) return label;
        return id;
    }

    void RefreshTopicLabels()
    {
        foreach (var (id, label) in Interests)
        {
            topicCounts.TryGetValue(id, out int count);
            topicLabels[id].text = count > 0 ? label + "  (" + count + ")" : label;
        }
    }

    // Sparade chattar

    void OnConvList(ConvSummary[] list)
    {
        convs = list != null ? list.ToList() : new List<ConvSummary>();
        if (view == "conv" && convId != null)
        {
            ConvSummary current = convs.Find(c => c.id == convId);
            if (current != null)
            {
                // Någon annan bytte namn: visa det nya i rutan, om man inte håller på att skriva där
                if (current.title != convTitle && !groupTitleInput.isFocused) groupTitleInput.text = current.title ?? "";
                convTitle = current.title ?? "";
                convMembers = current.members ?? new string[0];
                convOwner = current.owner ?? "";
                current.unread = 0; // man läser den just nu
                RefreshChatUi();
                if (groupDialog.activeSelf) RenderGroupDialog();
            }
            else if (convTitle.Length > 0)
            {
                // Chatten finns inte längre i listan: man har tagits bort ur gruppen
                BackToLobby();
                ShowToast("Du är inte med i gruppen längre.", null);
                return;
            }
        }
        RenderLobby();
    }

    // Bara om man väntar på den: man skapade chatten eller har den öppen. Annars hann man gå någon annanstans.
    void OnConvHistory(Msg m)
    {
        bool waiting = newConvDialog.activeSelf || (view == "conv" && convId == m.chat);
        if (!waiting) return;
        LeaveChatState();
        view = "conv";
        convId = m.chat;
        convGroup = m.group;
        convTitle = m.title ?? "";
        convMembers = m.members ?? new string[0];
        convOwner = m.owner ?? "";
        ClearChat();
        ShowScreen(chatScreen);
        if (m.messages != null)
            foreach (HistoryItem msg in m.messages) AddConvMessage(msg.sender, msg.text, msg.t);
        if (m.messages == null || m.messages.Length == 0) AddSystem("Inga meddelanden än. Skriv något!");

        ConvSummary summary = convs.Find(c => c.id == convId);
        if (summary != null) summary.unread = 0;
        RenderLobby();
        RefreshChatUi();
        chatInput.ActivateInputField();
    }

    void OnConvMessage(Msg m)
    {
        bool viewing = view == "conv" && convId == m.chat;
        bool fromOther = !string.IsNullOrEmpty(m.sender) && m.sender != myName;
        if (viewing)
        {
            if (fromOther)
            {
                SetPartnerTyping(false);
                Notify();
            }
            AddConvMessage(m.sender, m.text, m.t);
            net.Send(new Msg { type = "conv_read", chat = m.chat });
        }

        // Listan uppdateras direkt, servern skickar inte hela listan för varje meddelande
        ConvSummary summary = convs.Find(c => c.id == m.chat);
        if (summary != null)
        {
            summary.last = new ConvLast { sender = m.sender ?? "", text = m.text, t = m.t };
            summary.updated = m.t;
            if (!viewing && fromOther) summary.unread++;
            convs.Sort((a, b) => b.updated.CompareTo(a.updated));
            RenderLobby();
        }
        if (!viewing && fromOther)
        {
            Notify();
            string chat = m.chat;
            ShowToast(m.sender + ": " + m.text, () => OpenConv(chat));
        }
    }

    // Meddelanden utan avsändare är t.ex. "anna lade till bea."
    void AddConvMessage(string sender, string text, long t)
    {
        if (string.IsNullOrEmpty(sender)) AddSystem(text);
        else AddChat(sender, text, 0, showName: convGroup, time: t);
    }

    void RenderLobbyMeta()
    {
        if (mode != "account") return;
        int unread = convs.Sum(c => c.unread);
        var parts = new List<string>();
        if (online > 0) parts.Add(online + " online");
        if (unread > 0) parts.Add(unread + " olästa");
        lobbyMeta.text = string.Join("  ·  ", parts);
    }

    void RenderLobby()
    {
        if (mode != "account") return;
        lobbyName.text = myName;
        Ui.SetAvatar(lobbyAvatar, myName);
        RenderLobbyMeta();

        for (int i = lobbyContent.childCount - 1; i >= 0; i--)
        {
            GameObject child = lobbyContent.GetChild(i).gameObject;
            child.SetActive(false); // Destroy sker först i slutet av framen
            Destroy(child);
        }
        Ui.Label(lobbyContent, "Mina chattar", 22, TextAnchor.MiddleLeft, Ui.TextColor, bold: true);
        if (convs.Count == 0)
        {
            Ui.Label(lobbyContent, "Inga chattar än. Tryck på Ny chatt och skriv någons användarnamn. Flera namn med komma blir en grupp.",
                16, TextAnchor.MiddleLeft, Ui.Muted);
            return;
        }
        foreach (ConvSummary c in convs) AddConvRow(c);
    }

    void AddConvRow(ConvSummary c)
    {
        var go = new GameObject("Chatt", typeof(RectTransform), typeof(Image), typeof(Button), typeof(HorizontalLayoutGroup), typeof(LayoutElement));
        go.transform.SetParent(lobbyContent, false);
        var image = go.GetComponent<Image>();
        image.color = c.unread > 0 ? Ui.Bubble : Ui.Panel;
        Ui.Round(image, 12f);
        var button = go.GetComponent<Button>();
        button.targetGraphic = image;
        string id = c.id;
        button.onClick.AddListener(() => OpenConv(id));
        go.GetComponent<LayoutElement>().preferredHeight = 64f;

        var layout = go.GetComponent<HorizontalLayoutGroup>();
        layout.padding = new RectOffset(12, 16, 8, 8);
        layout.spacing = 12f;
        layout.childAlignment = TextAnchor.MiddleLeft;
        layout.childControlWidth = true;
        layout.childControlHeight = true;
        layout.childForceExpandWidth = false;
        layout.childForceExpandHeight = false;

        Text avatar = Ui.Avatar(go.transform, 42f);
        Ui.SetAvatar(avatar, c.title);

        Transform body = Ui.Stack(go.transform, 2f);
        Ui.Size(body, 0f).flexibleWidth = 1f;
        string title = c.title + (c.group ? "  ·  " + (c.members != null ? c.members.Length : 0) + " pers" : "");
        Ui.Label(body, Shorten(title, PreviewLength), 17, TextAnchor.MiddleLeft, Ui.TextColor, bold: true);
        string preview = "Inga meddelanden än";
        if (c.last != null && !string.IsNullOrEmpty(c.last.text))
        {
            string who = string.IsNullOrEmpty(c.last.sender) ? "" : (c.last.sender == myName ? "Du" : c.last.sender) + ": ";
            preview = who + c.last.text;
        }
        Ui.Label(body, Shorten(preview, PreviewLength), 14, TextAnchor.MiddleLeft, c.unread > 0 ? Ui.TextColor : Ui.Muted);

        bool hasLast = c.last != null && c.last.t > 0;
        string right = c.unread > 0 ? c.unread + " ny" + (c.unread > 1 ? "a" : "") : hasLast ? Clock(c.last.t) : "";
        Text side = Ui.Label(go.transform, right, 14, TextAnchor.MiddleRight, c.unread > 0 ? Ui.Accent : Ui.Muted, bold: c.unread > 0);
        Ui.Size(side, 70f);
    }

    void OpenNewConv()
    {
        newConvNames.text = "";
        newConvTitle.text = "";
        newConvStatus.text = "";
        newConvDialog.SetActive(true);
        newConvDialog.transform.SetAsLastSibling();
        newConvNames.ActivateInputField();
    }

    void SubmitNewConv()
    {
        string[] names = newConvNames.text.Split(',').Select(n => n.Trim()).Where(n => n.Length > 0).ToArray();
        if (names.Length == 0)
        {
            newConvStatus.text = "Skriv minst ett användarnamn.";
            return;
        }
        newConvStatus.text = "Skapar...";
        net.Send(new Msg { type = "conv_create", members = names, title = newConvTitle.text.Trim() });
    }

    void OpenGroupDialog()
    {
        groupTitleInput.text = convTitle;
        groupAddInput.text = "";
        groupStatus.text = "";
        confirmLeaveGroup = false;
        leaveGroupLabel.text = "Lämna gruppen";
        RenderGroupDialog();
        groupDialog.SetActive(true);
        groupDialog.transform.SetAsLastSibling();
    }

    // Bara den som skapade gruppen kan ta bort andra
    void RenderGroupDialog()
    {
        bool iOwn = convOwner == myName;
        string ownerText = iOwn ? "Du skapade gruppen." : convOwner.Length > 0 ? convOwner + " skapade gruppen." : "";
        groupCount.text = convMembers.Length + (convMembers.Length == 1 ? " person. " : " personer. ") + ownerText;

        for (int i = groupMembersGrid.childCount - 1; i >= 0; i--)
        {
            GameObject child = groupMembersGrid.GetChild(i).gameObject;
            child.SetActive(false);
            Destroy(child);
        }
        foreach (string name in convMembers)
        {
            Transform cell = Ui.Row(groupMembersGrid, 6f);
            var layout = cell.GetComponent<HorizontalLayoutGroup>();
            layout.childForceExpandWidth = false;
            layout.childAlignment = TextAnchor.MiddleLeft;
            Ui.SetAvatar(Ui.Avatar(cell, 28f), name);
            Text label = Ui.Label(cell, name == myName ? name + " (du)" : name, 15, TextAnchor.MiddleLeft, Ui.TextColor);
            Ui.Size(label, 0f).flexibleWidth = 1f;
            if (iOwn && name != myName)
            {
                string who = name;
                Ui.Size(Ui.Button(cell, "Ta bort", Ui.Red, () => RemoveFromGroup(who), 13, 28f), 72f);
            }
        }
    }

    void RenameGroup()
    {
        string title = groupTitleInput.text.Trim();
        if (title.Length == 0 || title == convTitle) return;
        groupStatus.text = "";
        net.Send(new Msg { type = "conv_rename", chat = convId, title = title });
    }

    void AddToGroup()
    {
        string name = groupAddInput.text.Trim();
        if (name.Length == 0) return;
        groupStatus.text = "";
        net.Send(new Msg { type = "conv_add", chat = convId, name = name });
        groupAddInput.text = "";
    }

    void RemoveFromGroup(string name)
    {
        groupStatus.text = "";
        net.Send(new Msg { type = "conv_remove", chat = convId, name = name });
    }

    // Första klicket frågar, det andra lämnar
    void LeaveGroup()
    {
        if (!confirmLeaveGroup)
        {
            confirmLeaveGroup = true;
            leaveGroupLabel.text = "Tryck igen för att lämna";
            return;
        }
        StopTyping(); // innan man lämnar, efteråt tar servern inte emot det
        net.Send(new Msg { type = "conv_leave", chat = convId });
        BackToLobby();
    }

    void ResetSession()
    {
        LeaveChatState();
        lastPartner = null;
        myName = null;
        mode = null;
        pendingHello = null;
        online = 0;
        typingSentAt = -1f;
        typingChat = null;
        convs.Clear();
        topicCounts.Clear();
        RefreshTopicLabels();
        toast.SetActive(false);
        ClearChat();
        RefreshChatUi();
    }

    void RefreshChatUi()
    {
        leaveLabel.text = mode == "account" ? "Tillbaka" : "Lämna";
        nextBtn.gameObject.SetActive(view == "random");
        groupBtn.gameObject.SetActive(view == "conv" && convGroup);
        iceBtn.gameObject.SetActive(view != "conv");
        reportBtn.gameObject.SetActive(view != "conv");

        if (view == "conv")
        {
            chatName.text = convTitle.Length > 0 ? convTitle : "...";
            chatMeta.text = convGroup ? Shorten(string.Join(", ", convMembers), 70) : "Sparad chatt";
            Ui.SetAvatar(avatarLetter, convTitle);
            botBtn.gameObject.SetActive(false);
            chatInput.interactable = true;
            sendBtn.interactable = true;
            return;
        }

        if (view == "topic")
        {
            chatName.text = "#" + InterestLabel(topic);
            chatMeta.text = topicCount > 0 ? topicCount + " i rummet" : "";
            Ui.SetAvatar(avatarLetter, InterestLabel(topic));
            reportBtn.interactable = lastOtherSender != null;
            iceBtn.interactable = true;
            chatInput.interactable = true;
            sendBtn.interactable = true;
            botBtn.gameObject.SetActive(false);
            return;
        }

        bool hasPartner = partner != null;
        chatName.text = hasPartner ? partner : "Söker...";
        var meta = new List<string>();
        if (hasPartner && partnerIsBot) meta.Add("testbot");
        if (online > 0) meta.Add(online + " online");
        chatMeta.text = string.Join("  ·  ", meta);
        Ui.SetAvatar(avatarLetter, hasPartner ? partner : null);
        reportBtn.interactable = canReport;
        iceBtn.interactable = hasPartner;
        chatInput.interactable = hasPartner;
        sendBtn.interactable = hasPartner;
        botBtn.gameObject.SetActive(!hasPartner);
    }

    static string Shorten(string text, int max) => text.Length <= max ? text : text.Substring(0, max - 1) + "…";

    // Klockslag för ett meddelande. 0 betyder nu.
    static string Clock(long t) =>
        (t > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(t).LocalDateTime : DateTime.Now).ToString("HH:mm");

    // Meddelandelistan

    void ClearChat()
    {
        for (int i = content.childCount - 1; i >= 0; i--)
        {
            GameObject row = content.GetChild(i).gameObject;
            row.SetActive(false); // Destroy sker först i slutet av framen
            Destroy(row);
        }
        lastBubbleSender = null;
        bubbles.Clear();
        picker = null;
    }

    // showName: namnet ovanför första bubblan, där flera skriver (ämnesrum och grupper)
    // id > 0 går att reagera på. time: när meddelandet skickades, 0 = nu.
    void AddChat(string sender, string text, int id, bool showName = false, long time = 0)
    {
        bool mine = sender == myName;
        bool newSender = lastBubbleSender != sender;
        if (newSender) AddGap(8f);
        if (newSender && showName && !mine)
        {
            Transform nameRow = NewRow(TextAnchor.LowerLeft);
            Ui.Label(nameRow, sender, 13, TextAnchor.LowerLeft, Ui.Muted, bold: true);
        }
        lastBubbleSender = sender;

        Transform row = NewRow(mine ? TextAnchor.LowerRight : TextAnchor.LowerLeft);
        row.GetComponent<HorizontalLayoutGroup>().reverseArrangement = mine;
        GameObject bubble = Box(row, mine ? Ui.Accent : Ui.Bubble, 18f, MaxBubbleWidth,
            Ui.Label(null, text, 19, TextAnchor.UpperLeft, Ui.TextColor));
        Ui.Label(row, Clock(time), 12, TextAnchor.LowerLeft, Ui.Muted);

        if (id > 0)
        {
            var layout = bubble.GetComponent<LayoutElement>();
            bubbles[id] = new BubbleInfo { row = row.gameObject, layout = layout, baseWidth = layout.preferredWidth };
            bubble.GetComponentInChildren<Image>().raycastTarget = true;
            var button = bubble.AddComponent<Button>();
            button.transition = Selectable.Transition.None;
            button.onClick.AddListener(() => TogglePicker(id, mine));
        }
        Trim();
    }

    // Raden med ♥ ★ ☺ som visas under en bubbla man klickat på
    void TogglePicker(int id, bool mine)
    {
        if (!bubbles.TryGetValue(id, out BubbleInfo info) || info.row == null) return;
        bool sameBubble = picker != null && picker.transform.GetSiblingIndex() == info.row.transform.GetSiblingIndex() + 1;
        ClosePicker();
        if (sameBubble) return;

        Transform row = NewRow(mine ? TextAnchor.MiddleRight : TextAnchor.MiddleLeft);
        row.GetComponent<HorizontalLayoutGroup>().spacing = 4f;
        foreach (string emoji in Reactions)
        {
            string chosen = emoji;
            Button b = Ui.Button(row, emoji, Ui.Panel, () =>
            {
                net.Send(new Msg { type = "react", id = id, text = chosen });
                ClosePicker();
            }, 18, 36f, 18f);
            Ui.Size(b, 36f);
        }
        row.SetSiblingIndex(info.row.transform.GetSiblingIndex() + 1);
        picker = row.gameObject;
    }

    void ClosePicker()
    {
        if (picker == null) return;
        picker.SetActive(false);
        Destroy(picker);
        picker = null;
    }

    void SetReaction(int id, string sender, string emoji)
    {
        if (!bubbles.TryGetValue(id, out BubbleInfo info) || info.row == null) return;
        if (string.IsNullOrEmpty(emoji)) info.bySender.Remove(sender);
        else info.bySender[sender] = emoji;

        var parts = new List<string>();
        foreach (string e in Reactions)
        {
            int count = info.bySender.Values.Count(v => v == e);
            if (count > 0) parts.Add(count > 1 ? e + " " + count : e);
        }
        string label = string.Join("   ", parts);

        if (info.reactionsText == null)
        {
            info.reactionsText = Ui.Label(info.layout.transform, "", 14, TextAnchor.MiddleRight, Ui.TextColor);
        }
        info.reactionsText.text = label;
        info.reactionsText.gameObject.SetActive(label.Length > 0);

        // Bubblan blir bredare om reaktionerna inte får plats
        float needed = info.reactionsText.preferredWidth + 30f;
        info.layout.preferredWidth = Mathf.Min(MaxBubbleWidth, Mathf.Max(info.baseWidth, label.Length > 0 ? needed : 0f));
        scrollFrames = Mathf.Max(scrollFrames, 1);
    }

    void AddSystem(string text)
    {
        lastBubbleSender = null;
        AddGap(6f);
        Transform row = NewRow(TextAnchor.MiddleCenter);
        Ui.Label(row, text, 14, TextAnchor.MiddleCenter, Ui.Muted);
        AddGap(6f);
        Trim();
    }

    void AddIcebreaker(string sender, string question)
    {
        AddNotice("Fråga från " + (sender == myName ? "dig" : sender), question);
    }

    void AddNotice(string title, string body)
    {
        lastBubbleSender = null;
        AddGap(8f);
        Transform row = NewRow(TextAnchor.MiddleCenter);
        Text heading = Ui.Label(null, title, 12, TextAnchor.UpperCenter, Ui.Muted, bold: true);
        Text text = Ui.Label(null, body, 17, TextAnchor.UpperCenter, Ui.TextColor);
        Box(row, Ui.Panel, 12f, MaxBubbleWidth, heading, text);
        AddGap(8f);
        Trim();
    }

    Transform NewRow(TextAnchor alignment)
    {
        var go = new GameObject("Rad", typeof(RectTransform), typeof(HorizontalLayoutGroup));
        go.transform.SetParent(content, false);
        var layout = go.GetComponent<HorizontalLayoutGroup>();
        layout.childAlignment = alignment;
        layout.spacing = 8f;
        layout.childControlWidth = true;
        layout.childControlHeight = true;
        layout.childForceExpandWidth = false;
        layout.childForceExpandHeight = false;
        return go.transform;
    }

    // Rundad ruta runt texterna. Lika bred som texten, men högst maxWidth (sen radbryts den).
    static GameObject Box(Transform row, Color color, float radius, float maxWidth, params Text[] texts)
    {
        var go = new GameObject("Bubbla", typeof(RectTransform), typeof(VerticalLayoutGroup), typeof(LayoutElement));
        go.transform.SetParent(row, false);

        // Bakgrunden ligger i ett eget objekt som layouten ignorerar. Annars räknar layouten
        // med den rundade bildens minsta storlek och bubblan blir för hög.
        var background = new GameObject("Bakgrund", typeof(RectTransform), typeof(Image), typeof(LayoutElement));
        background.transform.SetParent(go.transform, false);
        background.GetComponent<LayoutElement>().ignoreLayout = true;
        Ui.Stretch((RectTransform)background.transform);
        var image = background.GetComponent<Image>();
        image.color = color;
        image.raycastTarget = false;
        Ui.Round(image, radius);

        var layout = go.GetComponent<VerticalLayoutGroup>();
        layout.padding = new RectOffset(14, 14, 8, 9);
        layout.spacing = 2f;
        layout.childControlWidth = true;
        layout.childControlHeight = true;
        layout.childForceExpandWidth = false; // true gör att bubblan vill ta hela raden
        layout.childForceExpandHeight = false;
        layout.childAlignment = texts.Length > 0 && texts[0].alignment == TextAnchor.UpperCenter
            ? TextAnchor.UpperCenter
            : TextAnchor.UpperLeft;

        float textWidth = 0f;
        foreach (Text t in texts)
        {
            t.transform.SetParent(go.transform, false);
            textWidth = Mathf.Max(textWidth, t.preferredWidth);
        }
        var size = go.GetComponent<LayoutElement>();
        size.preferredWidth = Mathf.Min(textWidth + layout.padding.horizontal + 2f, maxWidth);
        size.flexibleWidth = 0f;
        return go;
    }

    void AddGap(float height)
    {
        Ui.Spacer(content, height);
    }

    // Tar bort de äldsta raderna när listan blir för lång
    void Trim()
    {
        int active = 0;
        for (int i = 0; i < content.childCount; i++)
            if (content.GetChild(i).gameObject.activeSelf) active++;
        for (int i = 0; i < content.childCount && active > MaxRows; i++)
        {
            GameObject child = content.GetChild(i).gameObject;
            if (!child.activeSelf) continue;
            child.SetActive(false);
            Destroy(child);
            active--;
        }

        scrollFrames = 2;
    }
}
